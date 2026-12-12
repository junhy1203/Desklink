package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

type uacCaptureTarget struct {
	exe        string
	generation uint64
	size       uacSize
}

func (s *sessionDisplays) uacTarget() uacCaptureTarget {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.inputDesktopAway || s.uacFailed || s.uacExe == "" {
		return uacCaptureTarget{}
	}
	return uacCaptureTarget{s.uacExe, s.uacGeneration, s.activeVideo}
}

func (s *sessionDisplays) activateUAC(generation uint64, route *uacInputRoute, timestamp uint32) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.uacGeneration == generation && s.inputDesktopAway && !s.uacFailed {
		route.setRelative(s.relativePointer.Load())
		s.uac.Store(route)
		s.desktopFrameReady("uac", timestamp)
	}
}

func (s *sessionDisplays) setRelativePointer(relative bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.relativePointer.Store(relative)
	if route := s.uac.Load(); route != nil {
		route.setRelative(relative)
	}
}

func (s *sessionDisplays) finishUAC(generation uint64, route *uacInputRoute, failed bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	wasActive := s.uac.Load() == route
	if wasActive {
		s.setDesktopInputState(desktopInputPending)
		s.uac.Store(nil)
	}
	if !failed || !s.inputDesktopAway || s.uacGeneration != generation || s.uacFailed {
		return
	}
	s.uacFailed = true
	if !wasActive {
		// No verified UAC frame was available, for example on the lock screen.
		s.setDesktopInputState(desktopInputBlocked)
		return
	}
	// Consent often closes just before Windows returns to the normal desktop.
	time.AfterFunc(time.Second, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.inputDesktopAway && s.uacGeneration == generation && s.uacFailed {
			s.setDesktopInputState(desktopInputBlocked)
		}
	})
}

type uacInputRoute struct {
	mu       sync.Mutex
	size     uacSize
	seq      uint32
	held     bool
	pointer  [2]byte
	press    [2]uint16
	clicks   chan [5]byte
	relative bool
	cursor   [2]uint16
}

func (route *uacInputRoute) setRelative(relative bool) {
	route.mu.Lock()
	defer route.mu.Unlock()
	if route.relative != relative {
		route.held = false
		route.relative = relative
	}
}

func (route *uacInputRoute) accept(event []byte) {
	if len(event) != 16 || event[0] != 1 || event[3] != 0 {
		return
	}
	route.mu.Lock()
	defer route.mu.Unlock()
	seq := binary.LittleEndian.Uint32(event[4:])
	if seq <= route.seq {
		return
	}
	route.seq = seq
	op, flags := event[1], event[2]
	x, y := binary.LittleEndian.Uint32(event[8:]), binary.LittleEndian.Uint32(event[12:])
	var press, release bool
	pointer := [2]byte{op, 0}
	switch op {
	case 2: // Positioned left mouse
		press, release = flags == 1, flags == 0
	case 8: // Direct touch
		pointer[1] = (flags &^ touchKeepsMousePosition) >> 2
		press, release = flags&3 == 0, flags&3 == 2
	case 13: // Pen
		press, release = flags&3 == 0, flags&3 == 2
	case 5: // Release all
		route.held = false
		return
	case 6: // Relative trackpad or game mouse
		if !route.relative {
			route.relative = true
			route.cursor = [2]uint16{32768, 32768}
		}
		move := func(position uint16, delta int32, size int32) uint16 {
			return uint16(max(0, min(65535, int32(position)+max(-2048, min(2048, delta))*65536/size)))
		}
		route.cursor[0] = move(route.cursor[0], int32(x), route.size.width)
		route.cursor[1] = move(route.cursor[1], int32(y), route.size.height)
		return
	case 7: // Unpositioned left mouse uses the cursor drawn on the UAC frame.
		if !route.relative {
			return
		}
		x, y = uint32(route.cursor[0]), uint32(route.cursor[1])
		press, release = flags == 1, flags == 0
	default:
		return
	}
	if x > 65535 || y > 65535 {
		return
	}
	if press && route.held {
		// An overlapping contact is not an unambiguous confirmation.
		route.held = false
		return
	}
	if press {
		route.held = true
		route.pointer = pointer
		route.press = [2]uint16{uint16(x), uint16(y)}
	}
	if !press && route.held && route.pointer == pointer && (release || ((op == 8 || op == 13) && flags&3 == 1)) {
		const clickSlop = 2048
		dx, dy := int(x)-int(route.press[0]), int(y)-int(route.press[1])
		if dx < -clickSlop || dx > clickSlop || dy < -clickSlop || dy > clickSlop {
			route.held = false
			return
		}
	}
	if release && route.held && route.pointer == pointer {
		route.held = false
		click := [5]byte{uacClick}
		binary.LittleEndian.PutUint16(click[1:], uint16(x))
		binary.LittleEndian.PutUint16(click[3:], uint16(y))
		select {
		case route.clicks <- click:
		default:
		}
	}
}

func (route *uacInputRoute) frameRequest() [5]byte {
	route.mu.Lock()
	defer route.mu.Unlock()
	request := [5]byte{uacFrame}
	if route.relative {
		request[0] = uacFramePointer
		binary.LittleEndian.PutUint16(request[1:], route.cursor[0])
		binary.LittleEndian.PutUint16(request[3:], route.cursor[1])
	}
	return request
}

var errUACEnded = errors.New("UAC dialog closed")

func readUACFrame(pipe io.Reader, frame []byte) error {
	var status [1]byte
	if _, err := io.ReadFull(pipe, status[:]); err != nil {
		return fmt.Errorf("read UAC worker status: %w", err)
	}
	switch status[0] {
	case uacFrameReady:
		_, err := io.ReadFull(pipe, frame)
		if err != nil {
			return fmt.Errorf("read UAC frame: %w", err)
		}
		return nil
	case uacFrameNoPrompt:
		return errors.New("no active Windows consent window")
	case uacFrameUnavailable:
		return errors.New("Windows consent window pixels were unavailable")
	case uacFrameEnded:
		return errUACEnded
	default:
		return fmt.Errorf("unexpected UAC worker status %d", status[0])
	}
}

type uacFramePipe interface {
	io.ReadWriter
	SetDeadline(time.Time) error
}

func writeUACFrames(ctx context.Context, pipe uacFramePipe, route *uacInputRoute, encoder io.Writer) error {
	ticker := time.NewTicker(time.Second / uacFPS)
	defer ticker.Stop()
	frame := make([]byte, route.size.width*route.size.height*4)
	// A full-resolution raw frame can block on the encoder pipe. Keep the
	// worker responsive to clicks without buffering another frame or allowing
	// a click to advance the video clock. The command owns encoder shutdown.
	encode := make(chan struct{})
	encoded := make(chan error, 1)
	defer close(encode)
	go func() {
		for range encode {
			n, err := encoder.Write(frame)
			if err == nil && n != len(frame) {
				err = io.ErrShortWrite
			}
			encoded <- err
		}
	}()
	deadline := 3 * time.Second
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		request := route.frameRequest()
		if err := pipe.SetDeadline(time.Now().Add(deadline)); err != nil {
			return err
		}
		if _, err := pipe.Write(request[:]); err != nil {
			return err
		}
		if err := readUACFrame(pipe, frame); err != nil {
			return err
		}
		deadline = 1500 * time.Millisecond
		encode <- struct{}{}
		waitFrame, waitTick := encoded, ticker.C
		for waitFrame != nil || waitTick != nil {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-waitTick:
				waitTick = nil
			case err := <-waitFrame:
				if err != nil {
					return err
				}
				waitFrame = nil
			case click := <-route.clicks:
				if err := ctx.Err(); err != nil {
					return err
				}
				if _, err := pipe.Write(click[:]); err != nil {
					return err
				}
			}
		}
	}
}

func writeUACStatus(status string) {
	if local := os.Getenv("LOCALAPPDATA"); local != "" {
		line := time.Now().Format(time.RFC3339) + " " + status + "\n"
		_ = os.WriteFile(filepath.Join(local, "Desklink", "uac-capture.log"), []byte(line), 0600)
	}
}

func captureUAC(ctx context.Context, out *capturePublisher, start time.Time, displays *sessionDisplays, target uacCaptureTarget, q Quality, size uacSize, codec string, ready chan<- time.Time) (err error) {
	raw := size.rawSize()
	route := &uacInputRoute{size: raw, clicks: make(chan [5]byte, 1),
		relative: displays.relativePointer.Load(), cursor: [2]uint16{32768, 32768}}
	defer func() {
		displays.finishUAC(target.generation, route, ctx.Err() == nil)
		if err != nil && ctx.Err() == nil && !errors.Is(err, errUACEnded) {
			writeUACStatus("capture failed: " + err.Error())
		}
	}()
	select {
	case uacCaptureSlot <- struct{}{}:
		defer func() { <-uacCaptureSlot }()
	default:
		return errors.New("another connection is capturing a UAC dialog")
	}
	pipe, err := startUACPipe(ctx, target.exe)
	if err != nil {
		return fmt.Errorf("start UAC worker: %w", err)
	}
	defer pipe.Close()
	var dimensions [8]byte
	binary.LittleEndian.PutUint32(dimensions[:4], uint32(raw.width))
	binary.LittleEndian.PutUint32(dimensions[4:], uint32(raw.height))
	if err := pipe.SetWriteDeadline(time.Now().Add(time.Second)); err != nil {
		return err
	}
	if _, err := pipe.Write(dimensions[:]); err != nil {
		return fmt.Errorf("send UAC dimensions: %w", err)
	}
	rawDimensions := strconv.Itoa(int(raw.width)) + "x" + strconv.Itoa(int(raw.height))
	frameRate := strconv.Itoa(uacFPS)
	args := []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-probesize", "32", "-analyzeduration", "0",
		"-f", "rawvideo", "-pixel_format", "bgra", "-video_size", rawDimensions, "-framerate", frameRate, "-i", "pipe:0",
		"-pix_fmt", "yuv420p", "-enc_time_base", "1:" + frameRate, "-fps_mode", "cfr", "-delay", "0"}
	if raw != size {
		args = append(args, "-vf", "scale="+strconv.Itoa(int(size.width))+":"+strconv.Itoa(int(size.height))+",setsar=1")
	}
	cmd := exec.Command(*ffmpeg, q.encoderOutputArgs(args, codec)...)
	encoderInput, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	defer encoderInput.Close()
	child, cancel := context.WithCancel(ctx)
	written := make(chan error, 1)
	go func() {
		err := writeUACFrames(child, pipe, route, encoderInput)
		displays.finishUAC(target.generation, route, child.Err() == nil)
		_ = encoderInput.Close()
		written <- err
	}()
	defer func() {
		cancel()
		_ = pipe.Close()
		_ = encoderInput.Close()
		if frameErr := <-written; frameErr != nil && ctx.Err() == nil {
			err = errors.Join(err, frameErr)
		}
	}()
	var seq uint16
	firstFrame := func() {
		ready <- time.Now()
		displays.activateUAC(target.generation, route, out.clock.timestamp)
		out.trace.write("capture-backend", "uac")
		writeUACStatus(fmt.Sprintf("first frame published (%s, %dx%d; raw %dx%d)", codec, size.width, size.height, raw.width, raw.height))
	}
	out.pacePictures = true
	return captureCommand(child, cmd, q, nil, func(reader io.Reader) error {
		switch codec {
		case webrtc.MimeTypeAV1:
			return forwardAV1(reader, out, &seq, start, firstFrame)
		case webrtc.MimeTypeH265:
			return forwardHEVC(reader, out, &seq, start, firstFrame)
		default:
			return forwardAVC(reader, out, &seq, start, firstFrame)
		}
	})
}
