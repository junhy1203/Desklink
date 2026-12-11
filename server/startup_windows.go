package main

import (
	"encoding/xml"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const startupPrefs = `Software\Desklink\Settings`

func startupMode() string {
	key, err := registry.OpenKey(registry.CURRENT_USER, startupPrefs, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer key.Close()
	mode, _, _ := key.GetStringValue("Startup")
	return mode
}

func startupEnabled() bool {
	if task := administratorStartupTask(); task != "" {
		administratorStartupOnce.Do(func() {
			administratorStartupOn.Store(runTaskScheduler("/Query", "/TN", task) == nil)
		})
		return administratorStartupOn.Load()
	}
	switch startupMode() {
	case "task":
		return true
	case "off":
		return false
	}
	key, err := registry.OpenKey(registry.CURRENT_USER, startupKey, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	defer key.Close()
	_, _, err = key.GetStringValue("DesklinkHost")
	return err == nil
}

func startupTask() (string, string, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", "", err
	}
	sid := user.User.Sid.String()
	return "Desklink Host " + sid, sid, nil
}

func runTaskScheduler(args ...string) error {
	systemDir, err := windows.GetSystemDirectory()
	if err != nil {
		return err
	}
	cmd := exec.Command(filepath.Join(systemDir, "schtasks.exe"), args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("Task Scheduler: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func taskXML(sid, exe string) string {
	return startupTaskXML(sid, exe, "LeastPrivilege", "-tray-start")
}

func startupTaskXML(sid, exe, runLevel, args string) string {
	var executable, directory, arguments strings.Builder
	_ = xml.EscapeText(&executable, []byte(exe))
	_ = xml.EscapeText(&directory, []byte(filepath.Dir(exe)))
	_ = xml.EscapeText(&arguments, []byte(args))
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><UserId>%[1]s</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="User"><UserId>%[1]s</UserId><LogonType>InteractiveToken</LogonType><RunLevel>%[4]s</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>
  </Settings>
  <Actions Context="User"><Exec><Command>%[2]s</Command><Arguments>%[5]s</Arguments><WorkingDirectory>%[3]s</WorkingDirectory></Exec></Actions>
</Task>`, sid, executable.String(), directory.String(), runLevel, arguments.String())
}

func registerStartupTask(name, sid, exe string) error {
	return registerStartupXML(name, taskXML(sid, exe), "")
}

func registerStartupXML(name, body, directory string) error {
	file, err := os.CreateTemp(directory, "desklink-startup-*.xml")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.WriteString(body)
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return runTaskScheduler("/Create", "/TN", name, "/XML", file.Name(), "/F")
}

var administratorStartupOnce sync.Once
var administratorStartupOn atomic.Bool

func administratorStartupTask() string {
	exe, err := os.Executable()
	if err != nil || !protectedHostDirectory(filepath.Dir(exe)) {
		return ""
	}
	_, sid, err := startupTask()
	if err != nil {
		return ""
	}
	return "Desklink Administrator " + sid
}

func setAdministratorStartup(task string, enabled bool) error {
	_ = startupEnabled()
	if enabled {
		exe, err := os.Executable()
		if err != nil {
			return err
		}
		_, sid, err := startupTask()
		if err != nil {
			return err
		}
		args := `-tray-start -ffmpeg "` + filepath.Join(filepath.Dir(exe), "ffmpeg.exe") + `"`
		if err := registerStartupXML(task, startupTaskXML(sid, exe, "HighestAvailable", args), filepath.Dir(exe)); err != nil {
			return err
		}
	} else if err := runTaskScheduler("/Delete", "/TN", task, "/F"); err != nil && runTaskScheduler("/Query", "/TN", task) == nil {
		return err
	}
	administratorStartupOn.Store(enabled)
	return nil
}

func setStartup(enabled bool) error {
	if task := administratorStartupTask(); task != "" {
		return setAdministratorStartup(task, enabled)
	}
	task, sid, err := startupTask()
	if err != nil {
		return err
	}
	prefs, _, err := registry.CreateKey(registry.CURRENT_USER, startupPrefs, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer prefs.Close()
	run, _, err := registry.CreateKey(registry.CURRENT_USER, startupKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer run.Close()

	mode := "off"
	if enabled {
		exe, err := os.Executable()
		if err != nil {
			return err
		}
		mode = "task"
		if err := registerStartupTask(task, sid, exe); err != nil {
			if startupMode() == "task" {
				return err
			}
			if err := run.SetStringValue("DesklinkHost", `"`+exe+`" -tray-start`); err != nil {
				return err
			}
			mode = "run"
		}
	} else if startupMode() == "task" {
		if err := runTaskScheduler("/Delete", "/TN", task, "/F"); err != nil &&
			runTaskScheduler("/Query", "/TN", task) == nil {
			return err
		}
	}
	if mode != "run" {
		if err := run.DeleteValue("DesklinkHost"); err != nil && err != registry.ErrNotExist {
			return err
		}
	}
	return prefs.SetStringValue("Startup", mode)
}

func maintainStartup(action string) error {
	switch action {
	case "install":
		return setStartup(startupMode() != "off")
	case "upgrade-disabled":
		return setStartup(startupMode() != "" && startupMode() != "off")
	case "uninstall":
		if err := setStartup(false); err != nil {
			return err
		}
		key, err := registry.OpenKey(registry.CURRENT_USER, startupPrefs, registry.SET_VALUE)
		if err != nil {
			return err
		}
		defer key.Close()
		return key.DeleteValue("Startup")
	default:
		return fmt.Errorf("unknown startup maintenance action")
	}
}
