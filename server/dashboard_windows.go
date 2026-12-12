package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type dashboardProcess struct {
	mu          sync.Mutex
	address     string
	token       string
	stateDir    string
	command     *exec.Cmd
	control     io.WriteCloser
	done        chan struct{}
	closed      bool
	lastRestart time.Time
}

func (d *dashboardProcess) show(settings bool) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return errors.New("Desklink 호스트가 종료 중입니다.")
	}
	if d.control != nil {
		command := "home"
		if settings {
			command = "settings"
		}
		if _, err := io.WriteString(d.control, command+"\n"); err == nil {
			return nil
		}
		d.control.Close()
		d.control = nil
		if d.command != nil {
			_ = d.command.Process.Kill()
		}
	}
	launcher, err := filepath.Abs(filepath.Join("build", "desktop", "DesklinkDashboard.exe"))
	if err != nil {
		return err
	}
	cmd := exec.Command(launcher)
	cmd.Dir = filepath.Dir(launcher)
	control, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		control.Close()
		return err
	}
	done := make(chan struct{})
	if err := json.NewEncoder(control).Encode(struct {
		Address, Token, StateDir string
		Settings                 bool
	}{d.address, d.token, d.stateDir, settings}); err != nil {
		control.Close()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return err
	}
	d.command, d.control, d.done = cmd, control, done
	go func() {
		err := cmd.Wait()
		close(done)
		d.mu.Lock()
		current := d.command == cmd
		if current {
			d.command, d.control, d.done = nil, nil, nil
		}
		closed := d.closed
		restart := current && !closed && err != nil && time.Since(d.lastRestart) >= time.Minute
		if restart {
			d.lastRestart = time.Now()
		}
		d.mu.Unlock()
		if err != nil && !closed {
			log.Printf("Desklink 대시보드 종료: %v", err)
		}
		if restart {
			if err := d.show(settings); err != nil {
				log.Printf("대시보드 복구 실패: %v", err)
			}
		}
	}()
	return nil
}

func (d *dashboardProcess) close() {
	d.mu.Lock()
	d.closed = true
	done, process := d.done, d.command
	if d.control != nil {
		_ = d.control.Close()
	}
	d.mu.Unlock()
	if done == nil {
		return
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		_ = process.Process.Kill()
	}
}

// Keep a single writer for the profile from the start of initialization.
// For a user-writable profile the PID is only a hint, never proof of identity.
func claimProfile(dir string) (*os.File, error) {
	path := filepath.Join(dir, "host.lock")
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(name, windows.GENERIC_WRITE, windows.FILE_SHARE_READ,
		nil, windows.OPEN_ALWAYS, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(h), path)
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil || info.NumberOfLinks != 1 ||
		info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		file.Close()
		return nil, errors.New("invalid host lock file")
	}
	var data [4]byte
	binary.LittleEndian.PutUint32(data[:], windows.GetCurrentProcessId())
	if _, err := file.Write(data[:]); err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

func desktopInstance(dir string, focus bool) (*os.File, bool, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, false, err
	}
	token := windows.GetCurrentProcessToken()
	current, err := token.GetTokenUser()
	if err != nil {
		return nil, false, err
	}
	lock, clash := claimProfile(dir)
	if clash != nil && token.IsElevated() && !errors.Is(clash, windows.ERROR_SHARING_VIOLATION) {
		return nil, false, clash
	}
	user := windows.NewLazySystemDLL("user32.dll")
	find := user.NewProc("FindWindowExW")
	owner := user.NewProc("GetWindowThreadProcessId")
	class, _ := windows.UTF16PtrFromString(trayWindowName)
	for attempt := 0; ; attempt++ {
		var hwnd uintptr
		for {
			hwnd, _, _ = find.Call(0, hwnd, uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(class)))
			if hwnd == 0 {
				break
			}
			var pid uint32
			owner.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
			if !matchingHost(pid, exe, current.User.Sid, token.IsElevated()) {
				continue
			}
			if focus {
				user.NewProc("PostMessageW").Call(hwnd, trayShowDashboard, 0, 0)
			}
			return lock, true, nil
		}
		if clash == nil || attempt >= 12 {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if clash != nil {
		// A real host can still be initializing its encoder with no tray yet.
		if token.IsElevated() {
			return nil, true, nil // Only admins can hold the protected profile.
		}
		if f, err := os.Open(filepath.Join(dir, "host.lock")); err == nil {
			defer f.Close()
			var data [4]byte
			if _, err := io.ReadFull(f, data[:]); err == nil &&
				matchingHost(binary.LittleEndian.Uint32(data[:]), exe, current.User.Sid, false) {
				return nil, true, nil
			}
		}
	}
	return lock, false, nil
}

func matchingHost(pid uint32, exe string, user *windows.SID, elevated bool) bool {
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(process)
	var session, own uint32
	if windows.ProcessIdToSessionId(pid, &session) != nil ||
		windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &own) != nil || session != own {
		return false
	}
	var token windows.Token
	if windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token) != nil {
		return false
	}
	defer token.Close()
	peer, err := token.GetTokenUser()
	if err != nil || !user.Equals(peer.User.Sid) || token.IsElevated() != elevated {
		return false
	}
	path := make([]uint16, 32768)
	size := uint32(len(path))
	return windows.QueryFullProcessImageName(process, 0, &path[0], &size) == nil &&
		strings.EqualFold(windows.UTF16ToString(path[:size]), exe)
}
