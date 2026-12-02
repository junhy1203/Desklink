package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const updateURL = "https://desk.junhyuk.site/desklink-update.msrelease"
const maxUpdateSize = 80 << 20

//go:embed update_public_key.txt
var updatePublicKey []byte

var updateClient = &http.Client{Timeout: 2 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}}

type updateManifest struct {
	Version       string
	SchemaVersion int
	SHA256        string
}

func readUpdateEntry(entry *zip.File, limit int64) ([]byte, error) {
	if entry == nil || !entry.Mode().IsRegular() || entry.UncompressedSize64 > uint64(limit) {
		return nil, errors.New("invalid update archive entry")
	}
	r, err := entry.Open()
	if err != nil {
		return nil, err
	}
	defer r.Close()
	return io.ReadAll(io.LimitReader(r, limit+1))
}

type hostUpdate struct {
	version string
	files   *zip.Reader
}

func verifyHostUpdate(data io.ReaderAt, size int64, key *rsa.PublicKey) (*hostUpdate, error) {
	archive, err := zip.NewReader(data, size)
	if err != nil || len(archive.File) != 3 {
		return nil, errors.New("invalid signed update archive")
	}
	entries := map[string]*zip.File{}
	for _, entry := range archive.File {
		entries[entry.Name] = entry
	}
	manifest, err := readUpdateEntry(entries["release.json"], 8192)
	if err != nil {
		return nil, err
	}
	signature, err := readUpdateEntry(entries["release.sig"], 1024)
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(manifest)
	if err := rsa.VerifyPSS(key, crypto.SHA256, digest[:], signature, &rsa.PSSOptions{SaltLength: rsa.PSSSaltLengthEqualsHash}); err != nil {
		return nil, errors.New("update signature is invalid")
	}
	var release updateManifest
	if err := json.Unmarshal(manifest, &release); err != nil || release.SchemaVersion != 1 {
		return nil, errors.New("unsupported update manifest")
	}
	version, ok := strings.CutPrefix(release.Version, "desklink-windows-v")
	if !ok || !validWindowsVersion(version) {
		return nil, errors.New("update is for a different product")
	}
	if compareWindowsVersions(version, hostVersion) <= 0 {
		return nil, nil
	}
	payload, err := readUpdateEntry(entries["payload.zip"], maxUpdateSize)
	if err != nil {
		return nil, err
	}
	hash := sha256.Sum256(payload)
	if !strings.EqualFold(hex.EncodeToString(hash[:]), release.SHA256) {
		return nil, errors.New("update payload hash mismatch")
	}
	files, err := zip.NewReader(bytes.NewReader(payload), int64(len(payload)))
	if err != nil {
		return nil, err
	}
	return &hostUpdate{version: version, files: files}, nil
}

func validWindowsVersion(version string) bool {
	var x, y, z uint32
	n, _ := fmt.Sscanf(version, "%d.%d.%d", &x, &y, &z)
	return n == 3 && x <= 255 && y <= 255 && z <= 65535 && fmt.Sprintf("%d.%d.%d", x, y, z) == version
}

func compareWindowsVersions(a, b string) int {
	number := func(version string) int {
		var x, y, z int
		_, _ = fmt.Sscanf(version, "%d.%d.%d", &x, &y, &z)
		return x<<24 | y<<16 | z
	}
	return number(a) - number(b)
}

func downloadHostUpdate(ctx context.Context, folder string) (*hostUpdate, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, updateURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Cache-Control", "no-cache")
	res, err := updateClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.ContentLength > maxUpdateSize {
		return nil, fmt.Errorf("update download: HTTP %d", res.StatusCode)
	}
	file, err := os.CreateTemp(folder, "download-*.msrelease")
	if err != nil {
		return nil, err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	n, err := io.Copy(file, io.LimitReader(res.Body, maxUpdateSize+1))
	if err != nil || n > maxUpdateSize {
		return nil, errors.New("incomplete or oversized update download")
	}
	block, _ := pem.Decode(updatePublicKey)
	if block == nil {
		return nil, errors.New("invalid update trust key")
	}
	parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
	key, ok := parsed.(*rsa.PublicKey)
	if err != nil || !ok {
		return nil, errors.New("invalid update trust key")
	}
	return verifyHostUpdate(file, n, key)
}

func updateEntry(archive *zip.Reader, name string) *zip.File {
	for _, file := range archive.File {
		if file.Name == name {
			return file
		}
	}
	return nil
}

func copyUpdateFile(dst string, source io.Reader, limit int64) error {
	file, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	n, copyErr := io.Copy(file, io.LimitReader(source, limit+1))
	closeErr := file.Close()
	if n > limit {
		return errors.New("update file is too large")
	}
	return errors.Join(copyErr, closeErr)
}

func stageHostUpdate(archive *zip.Reader, stage, install string, protected bool) error {
	if !protected {
		data, err := readUpdateEntry(updateEntry(archive, "Desklink-Windows.msi"), maxUpdateSize)
		if err != nil {
			return err
		}
		return copyUpdateFile(filepath.Join(stage, "Desklink-Windows.msi"), bytes.NewReader(data), maxUpdateSize)
	}
	data, err := readUpdateEntry(updateEntry(archive, "Desklink-Windows.zip"), maxUpdateSize)
	if err != nil {
		return err
	}
	payload, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return err
	}
	root := filepath.Join(stage, "next")
	var total uint64
	for _, entry := range payload.File {
		if entry.FileInfo().IsDir() {
			continue
		}
		name := strings.ReplaceAll(entry.Name, `\`, "/")
		if !filepath.IsLocal(filepath.FromSlash(name)) || strings.Contains(name, ":") || !entry.Mode().IsRegular() || entry.UncompressedSize64 > maxUpdateSize-total {
			return errors.New("invalid host update file")
		}
		total += entry.UncompressedSize64
		if err := os.MkdirAll(filepath.Dir(filepath.Join(root, name)), 0700); err != nil {
			return err
		}
		in, err := entry.Open()
		if err != nil {
			return err
		}
		err = copyUpdateFile(filepath.Join(root, name), in, int64(entry.UncompressedSize64))
		in.Close()
		if err != nil {
			return err
		}
	}
	for _, name := range []string{"DesklinkHost.exe", "build/desk-input.exe", "build/desktop/DesklinkDashboard.exe", "clients/web/dist/index.html"} {
		if _, err := os.Stat(filepath.Join(root, name)); err != nil {
			return err
		}
	}
	encoder, err := os.Open(filepath.Join(install, "ffmpeg.exe"))
	if err != nil {
		return err
	}
	defer encoder.Close()
	dest := filepath.Join(root, "ffmpeg.exe")
	if err := copyUpdateFile(dest, encoder, encoderSize); err != nil {
		return err
	}
	return verifyEncoder(dest)
}

func protectedHostDirectory(dir string) bool {
	programFiles, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	return err == nil && windows.GetCurrentProcessToken().IsElevated() &&
		strings.EqualFold(filepath.Dir(dir), programFiles) &&
		strings.HasPrefix(strings.ToLower(filepath.Base(dir)), "desklink-administrator-")
}

func hostUpdateInstallDir() (string, bool, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", false, err
	}
	dir := filepath.Dir(exe)
	if protectedHostDirectory(dir) {
		return dir, true, nil
	}
	local := filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "Desklink")
	if !strings.EqualFold(dir, local) || windows.GetCurrentProcessToken().IsElevated() {
		return "", false, errors.New("Windows 설치본에서 업데이트할 수 있습니다.")
	}
	return dir, false, nil
}

func confirmHostUpdate(version string) bool {
	title, _ := windows.UTF16PtrFromString("Desklink 업데이트")
	message, _ := windows.UTF16PtrFromString("Desklink " + version + "을 설치할까요?\n\n설치하는 동안 진행 중인 원격 연결이 종료되고 호스트가 다시 시작됩니다.")
	const yesNoDefaultNo = 0x00000004 | 0x00000100
	const questionForeground = 0x00000020 | 0x00010000 | 0x00040000
	answer, _, _ := windows.NewLazySystemDLL("user32.dll").NewProc("MessageBoxW").Call(
		0, uintptr(unsafe.Pointer(message)), uintptr(unsafe.Pointer(title)), yesNoDefaultNo|questionForeground,
	)
	return answer == 6 // IDYES
}

func (p *profile) installUpdate() {
	status := "업데이트를 설치할 수 없습니다."
	defer func() {
		p.Lock()
		p.updateStatus, p.updating = status, false
		p.Unlock()
	}()
	if p.ctx.Err() != nil {
		return
	}
	install, protected, err := hostUpdateInstallDir()
	if err != nil {
		status = err.Error()
		return
	}
	parent := ""
	if protected {
		parent = filepath.Dir(install)
	}
	stage, err := os.MkdirTemp(parent, "Desklink-update-")
	if err != nil {
		return
	}
	keepStage := false
	defer func() {
		if !keepStage {
			_ = os.RemoveAll(stage)
		}
	}()
	update, err := downloadHostUpdate(p.ctx, stage)
	if err != nil {
		log.Printf("Desklink update verification: %v", err)
		status = "업데이트를 다운로드하거나 서명을 확인하지 못했습니다."
		return
	}
	if update == nil {
		status = "최신 버전을 사용 중입니다."
		return
	}
	if err := stageHostUpdate(update.files, stage, install, protected); err != nil {
		log.Printf("Desklink update staging: %v", err)
		return
	}
	current, err := os.Open(filepath.Join(install, "DesklinkHost.exe"))
	if err != nil {
		return
	}
	worker := filepath.Join(stage, "DesklinkUpdate.exe")
	err = copyUpdateFile(worker, current, maxUpdateSize)
	current.Close()
	if err != nil {
		return
	}
	if p.ctx.Err() != nil {
		return
	}
	p.Lock()
	p.updateStatus = "이 PC의 Windows 확인 창에서 업데이트를 승인해 주세요."
	p.Unlock()
	if !confirmHostUpdate(update.version) {
		status = "업데이트를 취소했습니다."
		return
	}
	p.Lock()
	defer p.Unlock()
	p.a.Lock()
	if p.ctx.Err() != nil {
		p.a.Unlock()
		return
	}
	paused := p.a.paused
	p.a.paused = true
	p.a.Unlock()
	cmd := exec.Command(worker, "-apply-update", fmt.Sprint(os.Getpid()), install, update.version)
	cmd.Dir = stage
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if err := cmd.Start(); err != nil {
		p.a.Lock()
		p.a.paused = paused
		p.a.Unlock()
		return
	}
	_ = cmd.Process.Release()
	keepStage = true
	status = "업데이트를 설치하고 Desklink를 다시 시작합니다."
	p.a.command("stop")
	p.cancel()
}

func runHostUpdateWorker(pid uint32, install, expectedVersion string) error {
	worker, err := os.Executable()
	if err != nil {
		return err
	}
	stage := filepath.Dir(worker)
	protected := protectedHostDirectory(install)
	local := filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "Desklink")
	if !validWindowsVersion(expectedVersion) || compareWindowsVersions(expectedVersion, hostVersion) <= 0 ||
		!strings.HasPrefix(filepath.Base(stage), "Desklink-update-") || (!protected && (windows.GetCurrentProcessToken().IsElevated() || !strings.EqualFold(install, local))) ||
		(protected && !strings.EqualFold(filepath.Dir(stage), filepath.Dir(install))) {
		return errors.New("invalid updater location")
	}
	process, err := windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
	if err == nil {
		result, waitErr := windows.WaitForSingleObject(process, 20000)
		windows.CloseHandle(process)
		if waitErr != nil || result != windows.WAIT_OBJECT_0 {
			return errors.New("기존 Desklink 종료를 기다리는 중 시간이 초과되었습니다.")
		}
	} else if !errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
		return err
	}
	launch := func() (*os.Process, error) {
		args := []string{"-tray-start"}
		if protected {
			args = append(args, "-ffmpeg", filepath.Join(install, "ffmpeg.exe"))
		}
		cmd := exec.Command(filepath.Join(install, "DesklinkHost.exe"), args...)
		cmd.Dir = install
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		return cmd.Process, nil
	}
	start := func() error {
		process, err := launch()
		if err != nil {
			return err
		}
		return process.Release()
	}
	if !protected {
		system, err := windows.GetSystemDirectory()
		if err != nil {
			return errors.Join(err, start())
		}
		installer := exec.Command(filepath.Join(system, "msiexec.exe"), "/i", filepath.Join(stage, "Desklink-Windows.msi"), "/passive", "/norestart")
		return errors.Join(installer.Run(), start())
	}
	backup := filepath.Join(stage, "previous")
	if err := moveUpdateDirectory(install, backup); err != nil {
		return errors.Join(err, start())
	}
	if err := moveUpdateDirectory(filepath.Join(stage, "next"), install); err != nil {
		if rollbackErr := moveUpdateDirectory(backup, install); rollbackErr != nil {
			return errors.Join(err, rollbackErr)
		}
		return errors.Join(err, start())
	}
	started, err := launch()
	if err == nil {
		if waitForUpdatedHost(expectedVersion) {
			return started.Release()
		}
		_ = started.Kill()
		_, _ = started.Wait()
		err = errors.New("업데이트된 호스트가 준비되지 않았습니다. 이전 버전을 복구합니다.")
	}
	if moveErr := moveUpdateDirectory(install, filepath.Join(stage, "failed")); moveErr != nil {
		return errors.Join(err, moveErr)
	}
	if moveErr := moveUpdateDirectory(backup, install); moveErr != nil {
		return errors.Join(err, moveErr)
	}
	return errors.Join(err, start())
}

func moveUpdateDirectory(from, to string) error {
	var err error
	for range 20 {
		err = os.Rename(from, to)
		if err == nil || (!errors.Is(err, windows.ERROR_SHARING_VIOLATION) && !errors.Is(err, windows.ERROR_ACCESS_DENIED)) {
			return err
		}
		time.Sleep(100 * time.Millisecond)
	}
	return err
}

func waitForUpdatedHost(expectedVersion string) bool {
	managerFile := filepath.Join(os.Getenv("LOCALAPPDATA"), "Desklink", "manager.bin")
	client := &http.Client{Timeout: time.Second, Transport: &http.Transport{}, CheckRedirect: updateClient.CheckRedirect}
	defer client.CloseIdleConnections()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if updatedHostReady(client, managerFile, expectedVersion) {
			return true
		}
		time.Sleep(250 * time.Millisecond)
	}
	return false
}

func updatedHostReady(client *http.Client, managerFile, expectedVersion string) bool {
	encrypted, err := os.ReadFile(managerFile)
	if err != nil {
		return false
	}
	clear, err := protect(encrypted, false)
	if err != nil {
		return false
	}
	var manager struct{ Addr, Token string }
	if json.Unmarshal(clear, &manager) != nil || !strings.HasPrefix(manager.Addr, "127.0.0.1:") || len(manager.Token) != 43 {
		return false
	}
	address := "http://" + manager.Addr
	parsed, err := url.Parse(address)
	if err != nil || parsed.Hostname() != "127.0.0.1" || parsed.User != nil || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Port() == "" {
		return false
	}
	req, err := http.NewRequest(http.MethodPost, address+"/manager", strings.NewReader(`{"action":"status"}`))
	if err != nil {
		return false
	}
	req.Header.Set("Authorization", "Bearer "+manager.Token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", address)
	res, err := client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	var status struct{ Version string }
	return res.StatusCode == http.StatusOK && json.NewDecoder(io.LimitReader(res.Body, 32<<10)).Decode(&status) == nil && status.Version == expectedVersion
}
