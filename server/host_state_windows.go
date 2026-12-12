package main

import (
	"errors"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The elevated profile is outside both the user tree and the replaceable
// installation. Never migrate per-user permissions, accounts or bearer files.
const hostStateACL = "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)S:(ML;OICI;NWNR;;;HI)"

func hostStateDirectory(elevated bool) (string, error) {
	if !elevated {
		dir := filepath.Join(os.Getenv("LOCALAPPDATA"), "Desklink")
		return dir, os.MkdirAll(dir, 0700)
	}
	root, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	if err != nil {
		return "", err
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(root, "Desklink-HostState-"+user.User.Sid.String())
	name, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return "", err
	}
	sd, err := windows.SecurityDescriptorFromString(hostStateACL)
	if err != nil {
		return "", err
	}
	sa := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	if err := windows.CreateDirectory(name, &sa); err != nil && !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return "", err
	}
	// Check the existing object without following a junction or accepting
	// read grants to non-administrators. The parent is protected Program Files.
	h, err := protectUACServiceImage(dir, true)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(h)
	actual, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return "", err
	}
	if err := checkHostStateACL(actual); err != nil {
		return "", err
	}
	return dir, nil
}

func checkHostStateACL(sd *windows.SECURITY_DESCRIPTOR) error {
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || acl.AceCount != 2 {
		return errors.New("invalid administrator profile ACL")
	}
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(acl, i, &ace); err != nil {
			return err
		}
		const inherit = windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE || ace.Header.AceFlags != inherit ||
			(!sid.IsWellKnown(windows.WinLocalSystemSid) && !sid.IsWellKnown(windows.WinBuiltinAdministratorsSid)) {
			return errors.New("unsafe administrator profile permissions")
		}
	}
	return nil
}
