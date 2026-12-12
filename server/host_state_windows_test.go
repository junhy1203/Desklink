package main

import (
	"fmt"
	"os"
	"os/exec"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestAdministratorProfileACL(t *testing.T) {
	for _, acl := range []string{
		hostStateACL,
		"D:P(A;OICI;FA;;;BA)(A;OICI;FR;;;BU)",
		"D:P(A;;FA;;;BA)(A;;FA;;;SY)",
		"D:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FR;;;WD)",
	} {
		sd, err := windows.SecurityDescriptorFromString(acl)
		if err != nil {
			t.Fatal(err)
		}
		if (checkHostStateACL(sd) == nil) != (acl == hostStateACL) {
			t.Fatalf("unexpected ACL decision for %s", acl)
		}
	}
}

func TestAdministratorRefusesUnknownGrant(t *testing.T) {
	p := profile{a: &admission{}, elevated: true}
	for _, action := range []string{"allow", "enable-direct"} {
		if _, ok := p.confirmManagement(action, "unknown"); ok {
			t.Fatal("unknown authorization target accepted", action)
		}
	}
}

func TestHostInstanceStartupLock(t *testing.T) {
	dir := t.TempDir()
	first, err := claimProfile(dir)
	if err != nil {
		t.Fatal(err)
	}
	if second, err := claimProfile(dir); err == nil {
		second.Close()
		t.Fatal("second writer accepted while first host is starting")
	}
	first.Close()
	next, err := claimProfile(dir)
	if err != nil {
		t.Fatal(err)
	}
	next.Close()
}

func TestHostInstanceIdentity(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	token := windows.GetCurrentProcessToken()
	current, err := token.GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	sid, pid, elevated := current.User.Sid, uint32(os.Getpid()), token.IsElevated()
	if !matchingHost(pid, exe, sid, elevated) || matchingHost(pid, exe+".other", sid, elevated) ||
		matchingHost(pid, exe, sid, !elevated) || matchingHost(0, exe, sid, elevated) {
		t.Fatal("host identity check failed")
	}
}

func TestUpdateReadyChild(t *testing.T) {
	if os.Getenv("DESKLINK_TEST_READY_CHILD") != "1" {
		return
	}
	fmt.Fprintf(os.Stdout, "%d %s\n", os.Getpid(), hostVersion)
	var b [1]byte
	_, _ = os.Stdin.Read(b[:])
	os.Exit(0)
}

func TestPrivateUpdateReadiness(t *testing.T) {
	for _, expected := range []string{hostVersion, "0.0.0-invalid"} {
		reader, writer, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(os.Args[0], "-test.run=^TestUpdateReadyChild$")
		cmd.Env = append(os.Environ(), "DESKLINK_TEST_READY_CHILD=1")
		cmd.Stdout = writer
		input, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		writer.Close()
		ok := waitForUpdatedHost(reader, cmd.Process, expected, 5*time.Second)
		input.Close()
		if err := cmd.Wait(); err != nil {
			t.Fatal(err)
		}
		if ok != (expected == hostVersion) {
			t.Fatal("incorrect readiness result for", expected)
		}
	}
}

func TestReadinessTimeoutAndWrongPID(t *testing.T) {
	self, err := os.FindProcess(os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	defer self.Release()
	for _, data := range []string{"", "0 " + hostVersion + "\n"} {
		reader, writer, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		if data != "" {
			fmt.Fprint(writer, data)
			writer.Close()
		}
		if waitForUpdatedHost(reader, self, hostVersion, 100*time.Millisecond) {
			t.Fatal("accepted invalid child acknowledgment")
		}
		writer.Close()
	}
}
