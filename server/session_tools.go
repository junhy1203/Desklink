package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"

	"github.com/pion/webrtc/v4"
	"golang.org/x/sys/windows"
)

var clipboardSequence = windows.NewLazySystemDLL("user32.dll").NewProc("GetClipboardSequenceNumber")

const maxClipboardUnits = 8192

type toolRequest struct {
	ID      int
	Action  string
	Enabled bool
	Text    string
}
type hostSwitch struct {
	input io.WriteCloser
	cmd   *exec.Cmd
	done  chan struct{}
	job   encoderJob
}

func (s *hostSwitch) close() {
	_ = s.input.Close() // lets the audio helper restore the original endpoint mute state
	if s.job != 0 {
		s.job.Close()
	}
	select {
	case <-s.done:
	case <-time.After(2 * time.Second):
		_ = s.cmd.Process.Kill()
		<-s.done
	}
}

func startSwitch(ctx context.Context, action string) (*hostSwitch, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cmd := exec.Command(*input, "--"+action)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	writer, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		writer.Close()
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		writer.Close()
		out.Close()
		return nil, err
	}
	s := &hostSwitch{input: writer, cmd: cmd, done: make(chan struct{})}
	ready := make(chan bool, 1)
	go func() {
		line, _ := bufio.NewReader(out).ReadString('\n')
		ready <- line == "ready\r\n" || line == "ready\n"
		cmd.Wait()
		close(s.done)
	}()
	if action == "privacy" {
		job, e := ownEncoder(cmd.Process.Pid)
		if e != nil {
			cmd.Process.Kill()
			s.close()
			return nil, e
		}
		s.job = job
	}
	select {
	case ok := <-ready:
		if ok {
			return s, nil
		}
	case <-time.After(3 * time.Second):
	case <-ctx.Done():
	}
	s.close()
	return nil, errors.New("host setting unavailable")
}

func clipboardText(parent context.Context, req toolRequest) (string, error) {
	ctx, cancel := context.WithTimeout(parent, 2*time.Second)
	defer cancel()
	flag := "--clipboard-get"
	if req.Action == "paste" {
		flag = "--clipboard-set"
	}
	cmd := exec.CommandContext(ctx, *input, flag)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if req.Action == "paste" {
		text := strings.ReplaceAll(req.Text, "\r\n", "\n")
		if strings.ContainsRune(text, 0) {
			return "", errors.New("클립보드 텍스트에 지원되지 않는 문자가 있습니다.")
		}
		if len(utf16.Encode([]rune(text))) > maxClipboardUnits {
			return "", errors.New("클립보드 텍스트가 너무 깁니다. 최대 8,192자까지 지원합니다.")
		}
		chars := utf16.Encode([]rune(strings.ReplaceAll(text, "\n", "\r\n")))
		var buf bytes.Buffer
		_ = binary.Write(&buf, binary.LittleEndian, chars)
		cmd.Stdin = &buf
		return "", clipboardError(cmd.Run())
	}
	b, err := cmd.Output()
	if err != nil {
		return "", clipboardError(err)
	}
	if len(b) > maxClipboardUnits*4 || len(b)%2 != 0 {
		return "", errors.New("invalid clipboard text")
	}
	chars := make([]uint16, len(b)/2)
	_ = binary.Read(bytes.NewReader(b), binary.LittleEndian, chars)
	text := strings.ReplaceAll(string(utf16.Decode(chars)), "\r\n", "\n")
	if len(utf16.Encode([]rune(text))) > maxClipboardUnits {
		return "", errors.New("Windows 클립보드 텍스트가 너무 깁니다. 최대 8,192자까지 지원합니다.")
	}
	return text, nil
}

func clipboardError(err error) error {
	if err == nil {
		return nil
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		switch exit.ExitCode() {
		case 3:
			return errors.New("다른 프로그램이 Windows 클립보드를 사용 중입니다. 잠시 후 다시 시도하세요.")
		case 6:
			return errors.New("Windows 클립보드 텍스트가 너무 깁니다. 최대 8,192자까지 지원합니다.")
		}
	}
	return errors.New("Windows 클립보드에 접근할 수 없습니다.")
}

func toolsChannel(parent context.Context, dc *webrtc.DataChannel, displays *sessionDisplays, access sessionAccess, viewOnly bool) <-chan struct{} {
	ctx, stop := context.WithCancel(parent)
	settings, _ := ctx.Value(viewerSettingsKey{}).(*viewerSettings)
	closed := make(chan struct{})
	dc.OnClose(stop)
	requests := make(chan toolRequest, 8)
	pads := make(chan []byte, 1)
	reply := func(id int, action string, enabled bool, text string, err error) {
		msg := map[string]any{"id": id, "action": action, "enabled": enabled, "text": text, "ok": err == nil}
		b, _ := json.Marshal(msg)
		_ = dc.SendText(string(b))
	}
	dc.OnMessage(func(m webrtc.DataChannelMessage) {
		if ctx.Err() != nil {
			return
		}
		if !m.IsString && len(m.Data) == 12 {
			if viewOnly {
				return
			}
			select {
			case <-pads:
			default:
			}
			select {
			case pads <- m.Data:
			default:
			}
			return
		}
		var req toolRequest
		if !m.IsString || len(m.Data) > 65536 || json.Unmarshal(m.Data, &req) != nil {
			return
		}
		select {
		case requests <- req:
		default:
			reply(req.ID, req.Action, false, "", errors.New("busy"))
		}
	})
	go func() {
		defer close(closed)
		defer stop()
		switches := map[string]*hostSwitch{}
		defer func() {
			for _, s := range switches {
				s.close()
			}
		}()
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case state := <-pads:
				if pad := switches["gamepad"]; pad != nil {
					_, _ = pad.input.Write(state)
				}
			case <-ticker.C:
				for action, s := range switches {
					select {
					case <-s.done:
						s.close()
						delete(switches, action)
						reply(0, action, false, "", nil)
					default:
					}
				}
			case req := <-requests:
				if ctx.Err() != nil {
					return
				}
				var result string
				var err error
				if !toolAllowed(access, req.Action) ||
					(viewOnly && req.Action != "permissions" && req.Action != "outputs" && req.Action != "select-output") {
					reply(req.ID, req.Action, false, "호스트가 이 기능을 허용하지 않았습니다.", errors.New("access denied"))
					continue
				}
				switch req.Action {
				case "permissions":
					encoded, _ := json.Marshal(struct {
						sessionAccess
						HostVersion  string `json:"hostVersion"`
						HostSettings bool   `json:"hostSettings,omitempty"`
					}{access, hostVersion, settings != nil && access.HostChanges && !viewOnly})
					result = string(encoded)
				case "host-settings":
					result, err = settings.handle(ctx, req)
					if err != nil {
						result = err.Error()
					}
				case "outputs", "select-output", "virtual-count", "fit-output", "add-output":
					result, err = displays.tool(ctx, req)
					if err != nil {
						result = err.Error()
					}
				case "clipboard-version":
					sequence, _, _ := clipboardSequence.Call()
					result = fmt.Sprint(sequence)
				case "copy", "paste":
					result, err = clipboardText(ctx, req)
					if err != nil {
						result = err.Error()
					}
				case "privacy", "mute", "gamepad":
					if s := switches[req.Action]; s != nil && !req.Enabled {
						s.close()
						delete(switches, req.Action)
					} else if s == nil && req.Enabled {
						var started *hostSwitch
						started, err = startSwitch(ctx, req.Action)
						if err == nil {
							switches[req.Action] = started
						}
					}
				default:
					err = fmt.Errorf("unknown session tool")
				}
				reply(req.ID, req.Action, switches[req.Action] != nil, result, err)
			}
		}
	}()
	return closed
}

func toolAllowed(access sessionAccess, action string) bool {
	switch action {
	case "clipboard-version", "copy", "paste":
		return access.Clipboard
	case "privacy", "virtual-count", "fit-output", "add-output", "host-settings":
		return access.HostChanges
	default:
		return true
	}
}
