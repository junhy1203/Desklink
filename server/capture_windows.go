package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"
)

type captureBackend struct {
	path   string
	native atomic.Bool
	codec  string
}

func newCaptureBackend(codec string) *captureBackend {
	b := &captureBackend{path: filepath.Join(filepath.Dir(*input), "desk-capture.exe"), codec: codec}
	if *captureMode != "ffmpeg" && codec == webrtc.MimeTypeH264 {
		info, err := os.Stat(b.path)
		b.native.Store(*captureMode == "native" || (err == nil && !info.IsDir()))
	}
	return b
}

func (b *captureBackend) capture(ctx context.Context, out rtpWriter, start time.Time, displays *sessionDisplays, q Quality, process *videoCapture, ready chan<- time.Time, overlap bool) error {
	output, revision, err := displays.captureOutput(ctx)
	if err != nil {
		return err
	}
	d := display{output.handle, output.Width, output.Height}
	firstFrame := func() {
		ready <- time.Now()
		displays.activate(revision, output.handle)
	}
	var seq uint16
	if b.native.Load() {
		w, h := q.captureSize(d)
		args := []string{strconv.FormatUint(d.handle, 10), strconv.Itoa(d.width), strconv.Itoa(d.height),
			strconv.Itoa(w), strconv.Itoa(h), strconv.Itoa(q.FPS), strconv.Itoa(q.Mbps), strconv.Itoa(q.Preset), strconv.FormatBool(q.HideCursor)}
		published := false
		nativeCtx, stopNative := context.WithCancelCause(ctx)
		startup := time.AfterFunc(4*time.Second, func() { stopNative(errors.New("native capture did not produce its first frame")) })
		err = captureCommand(nativeCtx, exec.Command(b.path, args...), process.keyframes, func(r io.Reader) error {
			return forwardNativeAVC(r, out, &seq, start, func() {
				startup.Stop()
				published = true
			}, func() {
				process.native.Store(true)
				firstFrame()
			})
		})
		startup.Stop()
		if cause := context.Cause(nativeCtx); cause != nil {
			err = cause
		}
		stopNative(nil)
		process.native.Store(false)
		if ctx.Err() != nil || errors.Is(err, context.Canceled) || *captureMode == "native" || overlap {
			return err
		}
		b.native.Store(false)
		log.Printf("native video capture stopped, using FFmpeg: %v", err)
		if published {
			// Restart through the session's normal frame-boundary transition.
			return err
		}
	}
	return captureCommand(ctx, exec.Command(*ffmpeg, q.encoderArgs(d, b.codec)...), nil, func(r io.Reader) error {
		switch b.codec {
		case webrtc.MimeTypeAV1:
			return forwardAV1(r, out, &seq, start, firstFrame)
		case webrtc.MimeTypeH265:
			return forwardHEVC(r, out, &seq, start, firstFrame)
		default:
			return forwardAVC(r, out, &seq, start, firstFrame)
		}
	})
}

// The native helper emits DLV1 followed by a 12-byte little-endian header
// (payload size and capture-relative microseconds) for each Annex B access unit.
func forwardNativeAVC(in io.Reader, out rtpWriter, seq *uint16, start time.Time, publishing, ready func()) error {
	r := bufio.NewReaderSize(in, 65536)
	var header [12]byte
	if _, err := io.ReadFull(r, header[:4]); err != nil {
		return err
	}
	if string(header[:4]) != "DLV1" {
		return errors.New("invalid native capture stream")
	}
	var data []byte
	var base, firstPTS, lastPTS uint64
	first := true
	for {
		if _, err := io.ReadFull(r, header[:]); err != nil {
			return err
		}
		size := int(binary.LittleEndian.Uint32(header[:4]))
		pts := binary.LittleEndian.Uint64(header[4:])
		if size < 4 || size > 32<<20 || pts > uint64((time.Hour*24*30).Microseconds()) || (!first && pts <= lastPTS) {
			return fmt.Errorf("invalid native video frame: %d bytes at %d µs", size, pts)
		}
		if cap(data) < size {
			data = make([]byte, size+size/8)
		}
		data = data[:size]
		if _, err := io.ReadFull(r, data); err != nil {
			return err
		}
		if first {
			base = uint64(time.Since(start).Microseconds()) * 9 / 100
			firstPTS = pts
			publishing()
		}
		lastPTS = pts
		if err := packetizeAVC(data, uint32(base+(pts-firstPTS)*9/100), seq, out, true, true); err != nil {
			return err
		}
		if first {
			first = false
			ready()
		}
	}
}
