package main

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"os/exec"
	"path/filepath"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type dashboardProcess struct {
	mu          sync.Mutex
	address     string
	token       string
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
		Address, Token string
		Settings       bool
	}{d.address, d.token, settings}); err != nil {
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

func focusRunningDashboard() bool {
	user := windows.NewLazySystemDLL("user32.dll")
	find := user.NewProc("FindWindowW")
	post := user.NewProc("PostMessageW")
	name, _ := windows.UTF16PtrFromString(trayWindowName)
	for attempt := 0; attempt < 12; attempt++ {
		hwnd, _, _ := find.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(name)))
		if hwnd != 0 {
			result, _, _ := post.Call(hwnd, trayShowDashboard, 0, 0)
			return result != 0
		}
		time.Sleep(100 * time.Millisecond)
	}
	return false
}
