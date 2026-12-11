package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const uacPipePrefix = `\\.\pipe\Desklink-UAC-`

var uacCaptureSlot = make(chan struct{}, 1)

func localSystem(token windows.Token) bool {
	user, err := token.GetTokenUser()
	return err == nil && user.User.Sid.IsWellKnown(windows.WinLocalSystemSid)
}

// A service image must be safe to execute as SYSTEM. Keep handles without
// write/delete sharing until the service and the interactive worker are loaded.
func protectUACServiceImage(path string, directory bool) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ,
		windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return 0, err
	}
	if err := verifyUACServiceImage(handle, directory); err != nil {
		windows.CloseHandle(handle)
		return 0, err
	}
	return handle, nil
}

func verifyUACServiceImage(handle windows.Handle, directory bool) error {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 ||
		(info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != directory {
		return errors.New("unexpected service image path")
	}
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return err
	}
	trusted := func(sid *windows.SID) bool {
		return sid.IsWellKnown(windows.WinLocalSystemSid) || sid.IsWellKnown(windows.WinBuiltinAdministratorsSid) ||
			sid.String() == "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464" // TrustedInstaller
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !trusted(owner) {
		return errors.New("unprotected service image owner")
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil {
		return errors.New("missing service image ACL")
	}
	const writes = windows.GENERIC_WRITE | windows.GENERIC_ALL | windows.WRITE_DAC | windows.WRITE_OWNER |
		windows.DELETE | windows.FILE_WRITE_DATA | windows.FILE_APPEND_DATA | windows.FILE_WRITE_EA |
		0x40 /* FILE_DELETE_CHILD */ | windows.FILE_WRITE_ATTRIBUTES
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(acl, i, &ace); err != nil {
			return err
		}
		if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 || ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE ||
			(ace.Mask&writes != 0 && !trusted((*windows.SID)(unsafe.Pointer(&ace.SidStart)))) {
			return errors.New("service image is writeable outside Administrators")
		}
	}
	return nil
}

func uacServiceImage() string {
	exe, err := os.Executable()
	if err == nil && strings.EqualFold(filepath.Base(exe), "DesklinkHost.exe") &&
		protectedHostDirectory(filepath.Dir(exe)) {
		return exe
	}
	return ""
}

func connectUACPipe(ctx context.Context, pipe windows.Handle) error {
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(event)
	op := windows.Overlapped{HEvent: event}
	err = windows.ConnectNamedPipe(pipe, &op)
	if err == nil || errors.Is(err, windows.ERROR_PIPE_CONNECTED) {
		return nil
	}
	if !errors.Is(err, windows.ERROR_IO_PENDING) {
		return err
	}
	defer func() {
		var n uint32
		_ = windows.CancelIoEx(pipe, &op)
		_ = windows.GetOverlappedResult(pipe, &op, &n, true)
	}()
	for ctx.Err() == nil {
		result, err := windows.WaitForSingleObject(event, 100)
		if err != nil {
			return err
		}
		if result == windows.WAIT_OBJECT_0 {
			var n uint32
			return windows.GetOverlappedResult(pipe, &op, &n, false)
		}
	}
	return ctx.Err()
}

func startUACPipe(ctx context.Context, exe string) (*os.File, error) {
	var session uint32
	pid := uint32(os.Getpid())
	if err := windows.ProcessIdToSessionId(pid, &session); err != nil {
		return nil, err
	}
	if session == 0 || session != windows.WTSGetActiveConsoleSessionId() {
		return nil, errors.New("UAC capture needs the active Windows console")
	}
	for _, path := range []string{filepath.Dir(filepath.Dir(exe)), filepath.Dir(exe), exe} {
		handle, err := protectUACServiceImage(path, path != exe)
		if err != nil {
			return nil, err
		}
		defer windows.CloseHandle(handle)
	}
	suffix := secret(18)
	name := windows.StringToUTF16Ptr(uacPipePrefix + suffix)
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;GA;;;SY)(A;;GA;;;BA)")
	if err != nil {
		return nil, err
	}
	sa := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	pipe, err := windows.CreateNamedPipe(name, windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_FIRST_PIPE_INSTANCE|
		windows.FILE_FLAG_OVERLAPPED, windows.PIPE_REJECT_REMOTE_CLIENTS, 1, 4096, 65536, 0, &sa)
	if err != nil {
		return nil, err
	}
	connected := false
	defer func() {
		if !connected {
			windows.CloseHandle(pipe)
		}
	}()
	manager, err := mgr.Connect()
	if err != nil {
		return nil, err
	}
	defer manager.Disconnect()
	service, err := manager.CreateService("DesklinkUAC-"+suffix, exe, mgr.Config{
		StartType: mgr.StartManual, ServiceStartName: "LocalSystem",
	}, "-uac-service", suffix, strconv.FormatUint(uint64(pid), 10), strconv.FormatUint(uint64(session), 10))
	if err != nil {
		return nil, err
	}
	defer service.Close()
	if err = service.Start(); err != nil {
		_ = service.Delete()
		return nil, err
	}
	// SCM drops the registration after the one-shot worker exits.
	if err = service.Delete(); err != nil {
		_, _ = service.Control(svc.Stop)
		return nil, err
	}
	setup, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	if err := connectUACPipe(setup, pipe); err != nil {
		_, _ = service.Control(svc.Stop)
		return nil, err
	}
	var workerPID, workerSession uint32
	if windows.GetNamedPipeClientProcessId(pipe, &workerPID) != nil ||
		windows.ProcessIdToSessionId(workerPID, &workerSession) != nil ||
		workerSession != session || !uacProcessIsSystem(workerPID) {
		_, _ = service.Control(svc.Stop)
		return nil, errors.New("unexpected UAC pipe peer")
	}
	connected = true
	return os.NewFile(uintptr(pipe), "Desklink UAC pipe"), nil
}

func uacProcessIsSystem(pid uint32) bool {
	proc, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(proc)
	var token windows.Token
	if err := windows.OpenProcessToken(proc, windows.TOKEN_QUERY, &token); err != nil {
		return false
	}
	defer token.Close()
	return localSystem(token)
}

type uacService struct {
	suffix, parent string
	session        uint32
}

func (service uacService) Execute(_ []string, change <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}
	process, err := service.startWorker()
	if err != nil {
		return false, uint32(windows.ERROR_SERVICE_NOT_ACTIVE)
	}
	defer windows.CloseHandle(process)
	status <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case req := <-change:
			switch req.Cmd {
			case svc.Interrogate:
				status <- req.CurrentStatus
			case svc.Stop, svc.Shutdown:
				status <- svc.Status{State: svc.StopPending}
				_ = windows.TerminateProcess(process, 1)
				return false, 0
			}
		case <-ticker.C:
			if result, _ := windows.WaitForSingleObject(process, 0); result != uint32(windows.WAIT_TIMEOUT) {
				return false, 0
			}
		}
	}
}

func (service uacService) startWorker() (windows.Handle, error) {
	if service.session == 0 || service.session != windows.WTSGetActiveConsoleSessionId() ||
		!localSystem(windows.GetCurrentProcessToken()) {
		return 0, errors.New("invalid UAC service session")
	}
	exe, err := os.Executable()
	if err != nil {
		return 0, err
	}
	systemDir, err := windows.GetSystemDirectory()
	if err != nil {
		return 0, err
	}
	var serviceToken windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(),
		windows.TOKEN_QUERY|windows.TOKEN_DUPLICATE|windows.TOKEN_ADJUST_PRIVILEGES, &serviceToken); err != nil {
		return 0, err
	}
	defer serviceToken.Close()
	privileges := windows.Tokenprivileges{PrivilegeCount: 1}
	privileges.Privileges[0].Attributes = windows.SE_PRIVILEGE_ENABLED
	if err := windows.LookupPrivilegeValue(nil, windows.StringToUTF16Ptr("SeTcbPrivilege"), &privileges.Privileges[0].Luid); err != nil {
		return 0, err
	}
	if err := windows.AdjustTokenPrivileges(serviceToken, false, &privileges, 0, nil, nil); err != nil {
		return 0, err
	}
	var token windows.Token
	if err := windows.DuplicateTokenEx(serviceToken, windows.MAXIMUM_ALLOWED, nil,
		windows.SecurityImpersonation, windows.TokenPrimary, &token); err != nil {
		return 0, err
	}
	defer token.Close()
	if err := windows.SetTokenInformation(token, windows.TokenSessionId, (*byte)(unsafe.Pointer(&service.session)), 4); err != nil {
		return 0, err
	}
	cmd := windows.StringToUTF16Ptr(windows.ComposeCommandLine([]string{exe, "-uac-worker", service.suffix, service.parent}))
	info := windows.StartupInfo{Cb: uint32(unsafe.Sizeof(windows.StartupInfo{})), Desktop: windows.StringToUTF16Ptr(`WinSta0\Winlogon`)}
	var process windows.ProcessInformation
	if err := windows.CreateProcessAsUser(token, windows.StringToUTF16Ptr(exe), cmd, nil, nil, false,
		windows.CREATE_NO_WINDOW, nil, windows.StringToUTF16Ptr(systemDir), &info, &process); err != nil {
		return 0, err
	}
	windows.CloseHandle(process.Thread)
	return process.Process, nil
}

func runUACService(args []string) error {
	session, err := strconv.ParseUint(args[2], 10, 32)
	if err != nil {
		return fmt.Errorf("invalid desktop session: %w", err)
	}
	return svc.Run("DesklinkUAC-"+args[0], uacService{args[0], args[1], uint32(session)})
}
