package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strings"
	"testing"
	"time"
)

func TestUACRoutesOnlyAfterCaptureAndResumesFreshDesktop(t *testing.T) {
	var commands bytes.Buffer
	input := &controls{pipe: &commands, suspended: true}
	displays := &sessionDisplays{controls: input, changed: make(chan struct{}, 1), uacExe: "protected"}
	var states []string
	displays.sendStatus = func(state string) { states = append(states, state) }
	route := &uacInputRoute{}
	output := monitorOutput{handle: 10}
	size := uacSize{2560, 1440}
	displays.activate(0, output, 0, size)
	displays.setInputDesktopBlocked(true)
	target := displays.uacTarget()
	if displays.desktopInputState() != desktopInputPending || displays.uac.Load() != nil || target.exe == "" || target.size != size {
		t.Fatal("the Windows desktop switch must block input until a UAC frame is published")
	}

	displays.request("other display")
	if displays.uacTarget() != target {
		t.Fatal("a monitor request changed the active UAC capture target")
	}
	displays.activateUAC(target.generation, route, 1234)
	if displays.uac.Load() != route || displays.desktopInputState() != desktopInputReady || !input.suspended {
		t.Fatal("only UAC input should be enabled after its first frame")
	}
	displays.setRelativePointer(true)
	if route.frameRequest()[0] != uacFramePointer {
		t.Fatal("a live game mode change did not enable the prompt pointer")
	}
	route.held = true
	displays.setRelativePointer(false)
	if route.held || route.frameRequest()[0] != uacFrame {
		t.Fatal("mode change retained the old pointer or press")
	}
	displays.finishUAC(target.generation, route, true)
	if displays.uac.Load() != nil || displays.desktopInputState() != desktopInputPending {
		t.Fatal("closing a prompt must hold input without showing the local notice")
	}
	displays.setInputDesktopBlocked(false)
	displays.activateUAC(target.generation, route, 3456)
	if displays.uac.Load() != nil || displays.desktopInputState() != desktopInputPending || !input.suspended {
		t.Fatal("a late UAC frame restored input after leaving the secure desktop")
	}
	displays.activate(displays.revision, output, 0, size)
	if displays.desktopInputState() != desktopInputReady || input.suspended {
		t.Fatal("normal input did not resume on the fresh desktop capture")
	}
	if actual := strings.Join(states, ","); actual != "input-desktop-pending,input-desktop-frame:uac:1234,input-desktop-ready,input-desktop-pending,input-desktop-frame:normal:0,input-desktop-ready" {
		t.Fatalf("unexpected desktop status sequence: %s", actual)
	}
}

func TestUACFailedCaptureStaysBlockedForTheDesktopSwitch(t *testing.T) {
	displays := &sessionDisplays{
		controls: &controls{pipe: new(bytes.Buffer)}, changed: make(chan struct{}, 1), uacExe: "protected",
	}
	displays.setInputDesktopBlocked(true)
	target := displays.uacTarget()
	route := &uacInputRoute{}
	displays.finishUAC(target.generation, route, true)
	displays.activateUAC(target.generation, route, 100)
	if displays.uacTarget().exe != "" || displays.desktopInputState() != desktopInputBlocked || displays.uac.Load() != nil {
		t.Fatal("failed capture must leave the secure desktop blocked")
	}
	displays.setInputDesktopBlocked(false)
	displays.setInputDesktopBlocked(true)
	if next := displays.uacTarget(); next.exe == "" || next == target {
		t.Fatal("another desktop switch did not permit a fresh UAC capture")
	}
}

func TestUACManualClickInput(t *testing.T) {
	route := &uacInputRoute{size: uacSize{uacWidth, uacHeight}, clicks: make(chan [5]byte, 1)}
	send := func(op, flags byte, seq uint32, x, y int32) {
		var event [16]byte
		event[0], event[1], event[2] = 1, op, flags
		binary.LittleEndian.PutUint32(event[4:], seq)
		binary.LittleEndian.PutUint32(event[8:], uint32(x))
		binary.LittleEndian.PutUint32(event[12:], uint32(y))
		route.accept(event[:])
	}
	checkClick := func(x, y uint16) {
		t.Helper()
		select {
		case click := <-route.clicks:
			if click[0] != uacClick || binary.LittleEndian.Uint16(click[1:]) != x ||
				binary.LittleEndian.Uint16(click[3:]) != y {
				t.Fatalf("unexpected UAC click: %v", click)
			}
		default:
			t.Fatal("missing UAC click")
		}
	}
	send(2, 0, 1, 300, 450) // Unpaired button release.
	send(2, 3, 2, 300, 450) // Non-left button.
	send(2, 2, 3, 300, 450)
	send(3, 1, 4, 13, 0) // Keyboard.
	send(2, 1, 5, 300, 450)
	send(5, 0, 6, 0, 0) // Release-all or mode switch.
	send(2, 0, 7, 300, 450)
	if len(route.clicks) != 0 {
		t.Fatal("input other than a deliberate left click was forwarded")
	}

	send(2, 1, 8, 300, 450)
	send(2, 0, 9, 320, 460)
	checkClick(320, 460)
	send(8, 0x80, 10, 700, 800)
	send(8, 0x82, 11, 700, 800)
	checkClick(700, 800)
	send(6, 0, 12, 32, -10)
	request := route.frameRequest()
	if request[0] != uacFramePointer {
		t.Fatal("relative input did not add a cursor to the requested frame")
	}
	send(7, 1, 13, 0, 0)
	send(7, 0, 14, 0, 0)
	checkClick(binary.LittleEndian.Uint16(request[1:]), binary.LittleEndian.Uint16(request[3:]))
	send(8, 0, 15, 1000, 1000)
	send(8, 1, 16, 20000, 20000)
	send(8, 2, 17, 1000, 1000)
	send(8, 0, 18, 1000, 1000)
	send(8, 4, 19, 4000, 5000)
	send(8, 6, 20, 4000, 5000)
	send(8, 2, 21, 1000, 1000)
	if len(route.clicks) != 0 {
		t.Fatal("drags or overlapping contacts must not confirm a prompt")
	}
}

func TestUACClickWhileEncoderBlocked(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	host, worker := net.Pipe()
	defer host.Close()
	defer worker.Close()
	_ = worker.SetDeadline(time.Now().Add(time.Second))
	reader, encoder := io.Pipe()
	defer reader.Close()
	defer encoder.Close()
	route := &uacInputRoute{size: uacSize{2, 2}, clicks: make(chan [5]byte, 1),
		relative: true, cursor: [2]uint16{32768, 32768}}
	done := make(chan error, 1)
	go func() { done <- writeUACFrames(ctx, host, route, encoder) }()
	var request [5]byte
	if _, err := io.ReadFull(worker, request[:]); err != nil || request[0] != uacFramePointer {
		t.Fatalf("missing game cursor on first frame: %v, %v", request, err)
	}
	if _, err := worker.Write(make([]byte, 1+16)); err != nil {
		t.Fatal(err)
	}
	// Consume only the first byte so the encoder write is definitely blocked.
	if _, err := io.ReadFull(reader, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	down, up := [16]byte{1, 7, 1, 0, 1}, [16]byte{1, 7, 0, 0, 2}
	route.accept(down[:])
	route.accept(up[:])
	if _, err := io.ReadFull(worker, request[:]); err != nil || request != [5]byte{uacClick, 0, 128, 0, 128} {
		t.Fatalf("blocked encoder delayed the manual click: %v, %v", request, err)
	}
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation: %v", err)
	}
}

func TestUACPlacementKeepsMonitorScale(t *testing.T) {
	prompt := uacPrompt{bounds: uacRect{-1260, 390, -660, 690}, monitor: uacRect{-1920, 0, 0, 1080}}
	src, dest := prompt.placement(uacSize{1280, 720})
	if src != prompt.bounds || dest != (uacRect{440, 260, 840, 460}) {
		t.Fatalf("unexpected UAC placement for secondary monitor: %v -> %v", src, dest)
	}
	_, dest = prompt.placement(uacSize{720, 1080})
	if dest != (uacRect{247, 483, 472, 595}) {
		t.Fatalf("unexpected UAC placement in a portrait stream: %v", dest)
	}
}

func TestUACRawCaptureKeepsDesktopDetail(t *testing.T) {
	for _, size := range []uacSize{{2360, 1640}, {3840, 2160}, {2160, 3840}} {
		if got := size.rawSize(); got != size {
			t.Fatalf("UAC capture must keep the input pixels at %v, got %v", size, got)
		}
	}
	if got := (uacSize{7680, 4320}).rawSize(); got != (uacSize{4096, 2304}) {
		t.Fatalf("oversize capture should be bounded while preserving aspect, got %v", got)
	}
}

func TestUACMonitorLookupFailureKeepsVerifiedWindow(t *testing.T) {
	window := uacRect{700, 410, 1260, 650}
	primary := uacRect{0, 0, 1920, 1080}
	if got := uacMonitorBounds(window, uacRect{}, false, primary, uacRect{}); got != primary {
		t.Fatalf("missing monitor handle lost usable primary bounds: %v", got)
	}
	if got := uacMonitorBounds(window, uacRect{}, false, uacRect{}, uacRect{}); got != window {
		t.Fatalf("missing screen bounds lost verified prompt: %v", got)
	}
}

func TestUACWorkerReply(t *testing.T) {
	frame := make([]byte, 4)
	if err := readUACFrame(bytes.NewReader([]byte{uacFrameReady, 1, 2, 3, 4}), frame); err != nil || !bytes.Equal(frame, []byte{1, 2, 3, 4}) {
		t.Fatalf("frame reply: %v, %v", frame, err)
	}
	if err := readUACFrame(bytes.NewReader([]byte{uacFrameUnavailable}), frame); err == nil || !strings.Contains(err.Error(), "pixels") {
		t.Fatalf("capture failure was not preserved: %v", err)
	}
	if err := readUACFrame(bytes.NewReader([]byte{uacFrameEnded}), frame); !errors.Is(err, errUACEnded) {
		t.Fatalf("normal prompt close not recognized: %v", err)
	}
}
