package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const hostVersion = "1.0"
const startupKey = `Software\Microsoft\Windows\CurrentVersion\Run`

type hostPreferences struct {
	Paused  bool          `json:"paused"`
	Quality string        `json:"quality"`
	Access  sessionAccess `json:"access"`
}

type sessionAccess struct {
	Clipboard   bool `json:"clipboard"`
	HostChanges bool `json:"hostChanges"`
}

type sessionAccessKey struct{}

func requestedAccess(ctx context.Context) sessionAccess {
	if granted, ok := ctx.Value(sessionAccessKey{}).(sessionAccess); ok {
		return granted
	}
	return sessionAccess{Clipboard: *allowClipboard, HostChanges: *allowHostChanges}
}

func (p *profile) readPreferences() error {
	p.preferences.Quality = "auto"
	data, err := os.ReadFile(filepath.Join(filepath.Dir(p.path), "host-settings.json"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	return json.Unmarshal(data, &p.preferences)
}

func (p *profile) savePreferences(value hostPreferences) error {
	path := filepath.Join(filepath.Dir(p.path), "host-settings.json")
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if err = os.WriteFile(path+".new", data, 0600); err != nil {
		return err
	}
	if err = os.Rename(path+".new", path); err != nil {
		return err
	}
	p.preferences = value
	return nil
}

// Caller holds the profile mutex. The admission gate is shared by cloud and
// local invitation sessions and closes before any worker is canceled.
func (p *profile) setRunning(running, restart bool) {
	if restart || !running {
		p.a.Lock()
		p.a.paused = true
		p.a.code = ""
		if p.a.stop != nil {
			p.a.stop()
		}
		p.a.Unlock()
		for id, cancel := range p.workers {
			cancel()
			delete(p.workers, id)
			delete(p.status, id)
		}
	}
	if running {
		p.a.Lock()
		p.a.paused = false
		p.a.Unlock()
		for _, v := range p.accounts {
			if _, exists := p.workers[v.Secret]; !exists {
				p.start(v)
			}
		}
	}
}

func startupEnabled() bool {
	key, err := registry.OpenKey(registry.CURRENT_USER, startupKey, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	defer key.Close()
	_, _, err = key.GetStringValue("DesklinkHost")
	return err == nil
}

func setStartup(enabled bool) error {
	key, err := registry.OpenKey(registry.CURRENT_USER, startupKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()
	if !enabled {
		err = key.DeleteValue("DesklinkHost")
		if err == registry.ErrNotExist {
			return nil
		}
		return err
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	return key.SetStringValue("DesklinkHost", `"`+executable+`" -tray-start`)
}

func windowsVersion() string {
	version := windows.RtlGetVersion()
	name := "Windows"
	if version.MajorVersion == 10 && version.BuildNumber >= 22000 {
		name = "Windows 11"
	} else if version.MajorVersion == 10 {
		name = "Windows 10"
	}
	return fmt.Sprintf("%s · 빌드 %d", name, version.BuildNumber)
}

func openWindowsPowerSettings() error {
	return exec.Command(filepath.Join(os.Getenv("SystemRoot"), "System32", "rundll32.exe"),
		"url.dll,FileProtocolHandler", "ms-settings:powersleep").Start()
}

type qualityLimitKey struct{}

func limitQuality(ctx context.Context, q Quality) Quality {
	switch ctx.Value(qualityLimitKey{}) {
	case "balanced":
		q.FPS = min(q.FPS, 60)
		q.Mbps = min(q.Mbps, 15)
	case "economy":
		q.FPS = min(q.FPS, 30)
		q.Mbps = min(q.Mbps, 5)
	}
	return q
}

type hostLog struct {
	sync.Mutex
	lines []string
}

var _ io.Writer = (*hostLog)(nil)

func (l *hostLog) Write(data []byte) (int, error) {
	l.Lock()
	defer l.Unlock()
	l.lines = append(l.lines, strings.TrimSpace(string(data)))
	if len(l.lines) > 100 {
		l.lines = l.lines[1:]
	}
	return len(data), nil
}

func (l *hostLog) snapshot() []string {
	l.Lock()
	defer l.Unlock()
	return append([]string{}, l.lines...)
}
