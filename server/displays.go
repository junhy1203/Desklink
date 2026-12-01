package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type monitorOutput struct {
	ID      string `json:"id"`
	Number  int    `json:"number"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Primary bool   `json:"primary"`
	Virtual bool   `json:"virtual"`
	handle  uint64
}

func displayCommand(ctx context.Context, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, *input, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd.Output()
}

func listOutputs(ctx context.Context) ([]monitorOutput, error) {
	b, err := displayCommand(ctx, "--outputs")
	if err != nil {
		return nil, err
	}
	var outputs []monitorOutput
	for _, line := range strings.Split(string(bytes.TrimSpace(b)), "\n") {
		var o monitorOutput
		var primary, virtual int
		if _, err := fmt.Sscan(line, &o.ID, &o.handle, &o.Number, &o.Width, &o.Height, &primary, &virtual); err != nil {
			return nil, err
		}
		if o.handle == 0 || o.Width < 2 || o.Height < 2 {
			return nil, errors.New("invalid monitor bounds")
		}
		o.Primary = primary == 1
		o.Virtual = virtual == 1
		outputs = append(outputs, o)
	}
	if len(outputs) == 0 {
		return nil, errors.New("no active displays")
	}
	return outputs, nil
}

type sessionDisplays struct {
	mu        sync.Mutex
	selected  string
	revision  uint64
	settled   chan struct{}
	activated chan string
	changed   chan struct{}
	controls  *controls
}

func pickOutput(outputs []monitorOutput, id string) monitorOutput {
	fallback := outputs[0]
	for _, o := range outputs {
		if o.ID == id {
			return o
		}
		if o.Primary {
			fallback = o
		}
	}
	return fallback
}

func (s *sessionDisplays) request(id string) <-chan string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.controls.suspend(true)
	s.selected = id
	s.revision++
	s.activated = make(chan string, 1)
	select {
	case s.changed <- struct{}{}:
	default:
	}
	return s.activated
}

func (s *sessionDisplays) recoverOutput() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.settled != nil {
		return
	}
	s.controls.suspend(true)
	s.revision++
	select {
	case s.changed <- struct{}{}:
	default:
	}
}

func (s *sessionDisplays) snapshot(outputs []monitorOutput, capacity int) (string, error) {
	s.mu.Lock()
	id := pickOutput(outputs, s.selected).ID
	s.mu.Unlock()
	b, err := json.Marshal(map[string]any{"outputs": outputs, "selected": id, "driver": capacity > 0, "capacity": min(capacity, 8)})
	return string(b), err
}

func (s *sessionDisplays) tool(ctx context.Context, req toolRequest) (string, error) {
	outputs, err := listOutputs(ctx)
	if err != nil {
		return "", errors.New("Windows 출력 목록을 읽을 수 없습니다.")
	}
	probe, _ := displayCommand(ctx, "--vdd-status")
	capacity, _ := strconv.Atoi(strings.TrimSpace(string(probe)))
	switch req.Action {
	case "select-output":
		o := pickOutput(outputs, req.Text)
		if o.ID != req.Text {
			return "", errors.New("선택한 화면의 연결이 해제됐습니다.")
		}
		select {
		case actual := <-s.request(o.ID):
			if actual != o.ID {
				return "", errors.New("화면 구성이 바뀌었습니다. 모니터 목록을 새로고침하세요.")
			}
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(9 * time.Second):
			return "", errors.New("선택한 화면의 첫 프레임을 기다리는 중입니다. 목록을 새로고침하세요.")
		}
	case "virtual-count":
		n, err := strconv.Atoi(req.Text)
		if err != nil || n < 1 || n > 8 {
			return "", errors.New("가상 화면 수는 1~8개입니다.")
		}
		if n > capacity {
			return "", errors.New("호스트의 가상 출력 준비 수를 확인하세요.")
		}
		count := 0
		for _, output := range outputs {
			if output.Virtual {
				count++
			}
		}
		if count == n {
			return s.snapshot(outputs, capacity)
		}
		s.mu.Lock()
		before := pickOutput(outputs, s.selected)
		s.settled = make(chan struct{})
		s.revision++
		s.controls.suspend(true)
		s.mu.Unlock()
		stable := false
		defer func() {
			s.mu.Lock()
			close(s.settled)
			s.settled = nil
			if stable {
				s.controls.activateDisplay(before.handle)
				s.mu.Unlock()
				return
			}
			s.revision++
			select {
			case s.changed <- struct{}{}:
			default:
			}
			s.mu.Unlock()
		}()
		if _, err = displayCommand(ctx, "--vdd-count", strconv.Itoa(n)); err != nil {
			return "", errors.New("가상 디스플레이 드라이버에 요청을 전송하지 못했습니다.")
		}
		// Wait for Windows to publish active monitors on the new desktop layout.
		deadline := time.Now().Add(14 * time.Second)
		original := outputs
		fastPollUntil := time.Now().Add(2 * time.Second)
		for {
			outputs, err = listOutputs(ctx)
			count := 0
			for _, o := range outputs {
				if o.Virtual {
					count++
				}
			}
			if err == nil && count == n {
				for _, current := range outputs {
					if !current.Virtual {
						continue
					}
					for _, prior := range original {
						if prior.Virtual && prior.ID == current.ID && (prior.Width != current.Width || prior.Height != current.Height) {
							if _, err := displayCommand(ctx, "--restore-mode", strconv.Itoa(current.Number), strconv.Itoa(prior.Width), strconv.Itoa(prior.Height)); err != nil {
								return "", errors.New("가상 화면은 생성됐지만 이전 해상도를 복원하지 못했습니다. 목록을 새로고침하세요.")
							}
						}
					}
				}
				outputs, err = listOutputs(ctx)
				if err != nil {
					return "", err
				}
				after := pickOutput(outputs, before.ID)
				stable = before == after
				break
			}
			if time.Now().After(deadline) {
				return "", errors.New("드라이버에 요청을 전달했습니다. Windows 디스플레이 설정에서 가상 화면의 확장 상태를 확인하고 목록을 새로고침하세요.")
			}
			delay := 300 * time.Millisecond
			if time.Now().Before(fastPollUntil) {
				delay = 100 * time.Millisecond
			}
			select {
			case <-ctx.Done():
				return "", ctx.Err()
			case <-time.After(delay):
			}
		}
	}
	return s.snapshot(outputs, capacity)
}

func (s *sessionDisplays) captureOutput(ctx context.Context) (monitorOutput, uint64, error) {
	s.mu.Lock()
	settled := s.settled
	s.mu.Unlock()
	if settled != nil {
		select {
		case <-settled:
		case <-ctx.Done():
			return monitorOutput{}, 0, ctx.Err()
		}
	}
	outputs, err := listOutputs(ctx)
	if err != nil {
		return monitorOutput{}, 0, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	o := pickOutput(outputs, s.selected)
	if s.selected != "" && s.selected != o.ID {
		s.controls.suspend(true)
	}
	s.selected = o.ID
	return o, s.revision, nil
}

func (s *sessionDisplays) activate(revision uint64, handle uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if revision == s.revision && s.settled == nil {
		s.controls.activateDisplay(handle)
		if s.activated != nil {
			s.activated <- s.selected
			s.activated = nil
		}
	}
}
