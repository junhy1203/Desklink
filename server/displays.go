package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type monitorOutput struct {
	ID      string `json:"id"`
	Number  int    `json:"number"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Refresh int    `json:"refresh,omitempty"`
	Primary bool   `json:"primary"`
	Virtual bool   `json:"virtual"`
	handle  uint64
}

const displayCommandTimeout = 3 * time.Second

func displayCommand(ctx context.Context, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, displayCommandTimeout)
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
		if fields, err := fmt.Sscan(line, &o.ID, &o.handle, &o.Number, &o.Width, &o.Height, &primary, &virtual, &o.Refresh); fields < 7 {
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
	mu               sync.Mutex
	selected         string
	active           monitorOutput
	activeVideo      uacSize
	activeRevision   uint64
	revision         uint64
	refreshAttempt   captureRefreshAttempt
	settled          chan struct{}
	activated        chan displayActivation
	changed          chan struct{}
	controls         *controls
	inputDesktopAway bool
	desktopState     atomic.Uint32
	sendStatus       func(string)
	uacExe           string
	uacGeneration    uint64
	uacFailed        bool
	relativePointer  atomic.Bool
	uac              atomic.Pointer[uacInputRoute]
}

var displayLayout = make(chan struct{}, 1)

type displayActivation struct {
	id        string
	timestamp uint32
}

type desktopInputState uint32

const (
	desktopInputReady desktopInputState = iota
	desktopInputPending
	desktopInputBlocked
)

func (state desktopInputState) status() string {
	switch state {
	case desktopInputPending:
		return "input-desktop-pending"
	case desktopInputBlocked:
		return "input-desktop-blocked"
	default:
		return "input-desktop-ready"
	}
}

func (s *sessionDisplays) desktopInputState() desktopInputState {
	return desktopInputState(s.desktopState.Load())
}

func (s *sessionDisplays) setDesktopInputState(state desktopInputState) {
	if s.desktopState.Swap(uint32(state)) != uint32(state) && s.sendStatus != nil {
		s.sendStatus(state.status())
	}
}

// Sent on the ordered control channel before the legacy ready notification.
// Media and data may arrive in either order at the viewer.
func (s *sessionDisplays) desktopFrameReady(kind string, timestamp uint32) {
	if s.desktopInputState() != desktopInputReady && s.sendStatus != nil {
		s.sendStatus(fmt.Sprintf("input-desktop-frame:%s:%d", kind, timestamp))
	}
	s.setDesktopInputState(desktopInputReady)
}

type captureRefreshAttempt struct {
	output   monitorOutput
	revision uint64
	fps      int
}

type displayFit struct {
	ID                 string
	Width, Height, FPS int
}

func (fit displayFit) valid() bool {
	return fit.Width >= 160 && fit.Width <= 8192 && fit.Height >= 90 && fit.Height <= 8192 && fit.FPS >= 1 && fit.FPS <= 120
}

func (fit displayFit) apply(ctx context.Context, id string) error {
	_, err := displayCommand(ctx, "--fit-output-mode", id, strconv.Itoa(fit.Width),
		strconv.Itoa(fit.Height), strconv.Itoa(fit.FPS))
	return err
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

func (s *sessionDisplays) request(id string) <-chan displayActivation {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.controls.suspend(true)
	s.selected = id
	s.revision++
	s.activated = make(chan displayActivation, 1)
	select {
	case s.changed <- struct{}{}:
	default:
	}
	return s.activated
}

func (s *sessionDisplays) recoverOutput(ctx context.Context) {
	s.mu.Lock()
	if s.settled != nil || s.activated != nil || s.desktopInputState() != desktopInputReady || s.activeRevision != s.revision {
		s.mu.Unlock()
		return
	}
	active, revision := s.active, s.revision
	s.controls.suspend(true)
	s.mu.Unlock()

	outputs, err := listOutputs(ctx)
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx.Err() != nil || s.revision != revision || s.settled != nil || s.desktopInputState() != desktopInputReady {
		return
	}
	if err != nil {
		// A failed probe is not confirmation that the video source vanished.
		s.controls.activateDisplay(active.handle)
		return
	}
	if sameCaptureOutput(active, pickOutput(outputs, s.selected)) {
		s.controls.activateDisplay(active.handle)
		return
	}
	log.Print("active monitor changed; staging capture for the available output")
	s.revision++
	select {
	case s.changed <- struct{}{}:
	default:
	}
}

func (s *sessionDisplays) setInputDesktopBlocked(blocked bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inputDesktopAway == blocked {
		return
	}
	s.inputDesktopAway = blocked
	s.uacGeneration++
	if blocked {
		s.uacFailed = false
		s.controls.suspend(true)
		if s.uacExe == "" {
			s.setDesktopInputState(desktopInputBlocked)
			return
		}
		s.setDesktopInputState(desktopInputPending)
	} else if s.uac.Load() != nil {
		s.setDesktopInputState(desktopInputPending)
		s.uac.Store(nil)
	}
	// The encoder can keep publishing its last desktop texture across a UAC
	// switch. Reopen the selected output and let its first frame enable input.
	s.revision++
	select {
	case s.changed <- struct{}{}:
	default:
	}
}

func sameCaptureOutput(before, after monitorOutput) bool {
	return before.handle != 0 && before.handle == after.handle && before.ID == after.ID &&
		before.Width == after.Width && before.Height == after.Height
}

func (s *sessionDisplays) snapshot(outputs []monitorOutput, capacity int, timestamp *uint32) (string, error) {
	s.mu.Lock()
	id := pickOutput(outputs, s.selected).ID
	s.mu.Unlock()
	state := map[string]any{"outputs": outputs, "selected": id, "driver": capacity > 0, "capacity": min(capacity, 8), "autoFit": true}
	if timestamp != nil {
		state["rtpTimestamp"] = *timestamp
	}
	b, err := json.Marshal(state)
	return string(b), err
}

func (s *sessionDisplays) beginLayoutChange() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.settled = make(chan struct{})
	s.revision++
	s.controls.suspend(true)
}

func (s *sessionDisplays) finishLayoutChange(before monitorOutput, outputs []monitorOutput) {
	s.mu.Lock()
	defer s.mu.Unlock()
	close(s.settled)
	s.settled = nil
	if s.activeRevision+1 == s.revision && len(outputs) > 0 && sameCaptureOutput(s.active, before) &&
		sameCaptureOutput(before, pickOutput(outputs, before.ID)) {
		s.activeRevision = s.revision
		if s.desktopInputState() == desktopInputReady {
			s.controls.activateDisplay(before.handle)
		}
		return
	}
	s.revision++
	select {
	case s.changed <- struct{}{}:
	default:
	}
}

func (s *sessionDisplays) tool(ctx context.Context, req toolRequest) (string, error) {
	layoutCtx := ctx
	unlockLayout := func() {}
	if req.Action == "virtual-count" || req.Action == "add-output" || req.Action == "fit-output" {
		var cancel context.CancelFunc
		layoutCtx, cancel = context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		select {
		case displayLayout <- struct{}{}:
			unlockLayout = sync.OnceFunc(func() { <-displayLayout })
			defer unlockLayout()
		case <-layoutCtx.Done():
			return "", errors.New("다른 연결에서 Windows 디스플레이를 변경하는 중입니다. 잠시 후 다시 시도하세요.")
		}
	}
	outputs, err := listOutputs(layoutCtx)
	if err != nil {
		return "", errors.New("Windows 출력 목록을 읽을 수 없습니다.")
	}
	probe, _ := displayCommand(layoutCtx, "--vdd-status")
	capacity, _ := strconv.Atoi(strings.TrimSpace(string(probe)))
	var timestamp *uint32
	switch req.Action {
	case "select-output":
		o := pickOutput(outputs, req.Text)
		if o.ID != req.Text {
			return "", errors.New("선택한 화면의 연결이 해제됐습니다.")
		}
		if timestamp, err = s.selectOutput(ctx, o.ID); err != nil {
			return "", err
		}
	case "fit-output":
		var fit displayFit
		if json.Unmarshal([]byte(req.Text), &fit) != nil || !fit.valid() {
			return "", errors.New("화면 맞춤 크기가 올바르지 않습니다.")
		}
		s.mu.Lock()
		before := pickOutput(outputs, s.selected)
		s.mu.Unlock()
		if before.ID != fit.ID || !before.Virtual || before.Primary {
			return "", errors.New("출력할 보조 가상 화면을 먼저 선택하세요.")
		}
		s.beginLayoutChange()
		var applied []monitorOutput
		defer func() { s.finishLayoutChange(before, applied) }()
		if err = fit.apply(layoutCtx, before.ID); err != nil {
			applied, _ = listOutputs(layoutCtx)
			return "", errors.New("보조 가상 화면의 Windows 해상도를 맞추지 못했습니다.")
		}
		applied, err = listOutputs(layoutCtx)
		if err != nil {
			return "", err
		}
		outputs = applied
	case "virtual-count", "add-output":
		count := 0
		for _, output := range outputs {
			if output.Virtual {
				count++
			}
		}
		var fit displayFit
		n := count + 1
		if req.Action == "add-output" {
			if json.Unmarshal([]byte(req.Text), &fit) != nil || !fit.valid() {
				return "", errors.New("화면 맞춤 크기가 올바르지 않습니다.")
			}
		} else {
			n, err = strconv.Atoi(req.Text)
		}
		if err != nil || n < 1 || n > 8 {
			return "", errors.New("가상 화면 수는 1~8개입니다.")
		}
		if n > capacity {
			return "", errors.New("호스트의 가상 출력 준비 수를 확인하세요.")
		}
		if count == n {
			return s.snapshot(outputs, capacity, nil)
		}
		s.mu.Lock()
		before := pickOutput(outputs, s.selected)
		s.mu.Unlock()
		original := outputs
		var added string
		s.beginLayoutChange()
		outputs, added, err = updateVirtualOutputs(layoutCtx, n, original, fit)
		s.finishLayoutChange(before, outputs)
		unlockLayout()
		if err != nil {
			return "", err
		}
		if added != "" {
			if timestamp, err = s.selectOutput(ctx, added); err != nil {
				return "", err
			}
		}
	}
	return s.snapshot(outputs, capacity, timestamp)
}

func (s *sessionDisplays) selectOutput(ctx context.Context, id string) (*uint32, error) {
	select {
	case actual := <-s.request(id):
		if actual.id != id {
			return nil, errors.New("화면 구성이 바뀌었습니다. 모니터 목록을 새로고침하세요.")
		}
		return &actual.timestamp, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(9 * time.Second):
		return nil, errors.New("선택한 화면의 첫 프레임을 기다리는 중입니다. 목록을 새로고침하세요.")
	}
}

func updateVirtualOutputs(ctx context.Context, n int, original []monitorOutput, fit displayFit) ([]monitorOutput, string, error) {
	if _, err := displayCommand(ctx, "--vdd-count", strconv.Itoa(n)); err != nil {
		return nil, "", errors.New("가상 디스플레이 드라이버에 요청을 전송하지 못했습니다.")
	}
	// Wait for Windows to publish active monitors on the new desktop layout.
	deadline := time.Now().Add(14 * time.Second)
	priorByID := make(map[string]monitorOutput, len(original))
	for _, prior := range original {
		priorByID[prior.ID] = prior
	}
	fastPollUntil := time.Now().Add(2 * time.Second)
	for {
		outputs, err := listOutputs(ctx)
		count := 0
		for _, o := range outputs {
			if o.Virtual {
				count++
			}
		}
		if err == nil && count == n {
			var added string
			for _, current := range outputs {
				if !current.Virtual {
					continue
				}
				prior, existed := priorByID[current.ID]
				if !existed && !current.Primary && fit.valid() && added == "" {
					added = current.ID
				}
				if existed && prior.Virtual && (prior.Width != current.Width || prior.Height != current.Height ||
					(prior.Refresh > 1 && prior.Refresh != current.Refresh)) {
					if _, err := displayCommand(ctx, "--restore-mode", strconv.Itoa(current.Number), strconv.Itoa(prior.Width),
						strconv.Itoa(prior.Height), strconv.Itoa(prior.Refresh)); err != nil {
						return nil, "", errors.New("가상 화면은 생성됐지만 이전 해상도를 복원하지 못했습니다. 목록을 새로고침하세요.")
					}
				}
			}
			if fit.valid() {
				if added == "" || fit.apply(ctx, added) != nil {
					return nil, "", errors.New("가상 화면은 생성됐지만 이 기기에 맞춰 해상도를 설정하지 못했습니다.")
				}
			}
			outputs, err = listOutputs(ctx)
			return outputs, added, err
		}
		if time.Now().After(deadline) {
			return nil, "", errors.New("드라이버에 요청을 전달했습니다. Windows 디스플레이 설정에서 가상 화면의 확장 상태를 확인하고 목록을 새로고침하세요.")
		}
		delay := 300 * time.Millisecond
		if time.Now().Before(fastPollUntil) {
			delay = 100 * time.Millisecond
		}
		select {
		case <-ctx.Done():
			return nil, "", ctx.Err()
		case <-time.After(delay):
		}
	}
}

func (s *sessionDisplays) captureOutput(ctx context.Context, fps int, refreshStarted chan<- struct{}) (monitorOutput, uint64, error) {
	raiseRefresh := func(ctx context.Context, args ...string) ([]byte, error) {
		select {
		case refreshStarted <- struct{}{}:
		default:
		}
		return displayCommand(ctx, args...)
	}
	for ctx.Err() == nil {
		s.mu.Lock()
		settled, revision := s.settled, s.revision
		s.mu.Unlock()
		if settled != nil {
			select {
			case <-settled:
				continue
			case <-ctx.Done():
				return monitorOutput{}, 0, ctx.Err()
			}
		}
		outputs, err := listOutputs(ctx)
		s.mu.Lock()
		if s.revision != revision || s.settled != nil {
			s.mu.Unlock()
			continue
		}
		if err != nil {
			s.mu.Unlock()
			return monitorOutput{}, 0, err
		}
		o := pickOutput(outputs, s.selected)
		if s.selected != "" && s.selected != o.ID {
			s.controls.suspend(true)
		}
		s.selected = o.ID
		s.mu.Unlock()
		if s.tryRaiseCaptureRefresh(ctx, captureRefreshAttempt{o, revision, fps}, raiseRefresh) {
			continue
		}
		return o, revision, nil
	}
	return monitorOutput{}, 0, ctx.Err()
}

// Return true when capture must read the selected output again.
func (s *sessionDisplays) tryRaiseCaptureRefresh(ctx context.Context, attempt captureRefreshAttempt, command func(context.Context, ...string) ([]byte, error)) bool {
	o := attempt.output
	if !s.controls.allowHostChanges || !o.Virtual || o.Refresh <= 1 || o.Refresh >= attempt.fps {
		return false
	}
	lockCtx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	select {
	case displayLayout <- struct{}{}:
		defer func() { <-displayLayout }()
	case <-lockCtx.Done():
		return false
	}
	s.mu.Lock()
	selectionChanged := s.revision != attempt.revision || s.settled != nil
	repeated := s.refreshAttempt == attempt
	s.mu.Unlock()
	if selectionChanged || repeated {
		return selectionChanged
	}

	_, err := command(ctx, "--raise-output-refresh", o.ID, strconv.Itoa(attempt.fps))
	if ctx.Err() == nil {
		s.mu.Lock()
		s.refreshAttempt = attempt
		s.mu.Unlock()
		if err != nil {
			log.Printf("could not raise virtual display refresh for %d FPS: %v", attempt.fps, err)
		}
	}
	return true
}

func (s *sessionDisplays) activate(revision uint64, output monitorOutput, timestamp uint32, size uacSize) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if revision == s.revision && s.settled == nil {
		s.active = output
		s.activeVideo = size
		s.activeRevision = revision
		if !s.inputDesktopAway && s.controls.activateDisplay(output.handle) {
			s.desktopFrameReady("normal", timestamp)
			if s.activated != nil {
				s.activated <- displayActivation{s.selected, timestamp}
				s.activated = nil
			}
		}
	}
}
