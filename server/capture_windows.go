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
	"golang.org/x/sys/windows"
)

// Leave room for one nominal compressed frame while the sender paces the
// preceding picture. A small default Windows pipe otherwise blocks large
// encoder writes for much of the preceding picture's transmission time.
func encoderPipe(q Quality) (*os.File, *os.File, error) {
	size := uint32(min(512*1024, max(4096, q.Mbps*125000/q.FPS)))
	var reader, writer windows.Handle
	if err := windows.CreatePipe(&reader, &writer, nil, size); err != nil {
		return nil, nil, err
	}
	return os.NewFile(uintptr(reader), "|video-read"), os.NewFile(uintptr(writer), "|video-write"), nil
}

type captureBackend struct {
	path   string
	native atomic.Bool
	codec  string
}

func newCaptureBackend(codec string) *captureBackend {
	b := &captureBackend{path: filepath.Join(filepath.Dir(*input), "desk-capture.exe"), codec: codec}
	nativeAV1 := codec == webrtc.MimeTypeAV1 && *captureMode != "ffmpeg"
	nativeAVC := codec == webrtc.MimeTypeH264 && (*captureMode == "auto" || *captureMode == "native")
	if nativeAV1 || nativeAVC {
		info, err := os.Stat(b.path)
		b.native.Store(*captureMode == "native" || (err == nil && !info.IsDir()))
	}
	return b
}

func (b *captureBackend) capture(ctx context.Context, out *capturePublisher, start time.Time, displays *sessionDisplays, q Quality, process *videoCapture, ready chan<- time.Time, overlap bool) error {
	output, revision, err := displays.captureOutput(ctx, q.FPS, process.refreshStarted)
	if err != nil {
		return err
	}
	d := display{output.handle, output.Width, output.Height}
	firstFrame := func(width, height int) {
		ready <- time.Now()
		displays.activate(revision, output, out.clock.timestamp, uacSize{int32(width), int32(height)})
	}
	var seq uint16
	if b.native.Load() {
		w, h := q.captureSize(d)
		args := []string{strconv.FormatUint(d.handle, 10), strconv.Itoa(d.width), strconv.Itoa(d.height),
			strconv.Itoa(w), strconv.Itoa(h), strconv.Itoa(q.FPS), strconv.Itoa(q.Mbps), strconv.Itoa(q.Preset), strconv.FormatBool(q.HideCursor)}
		if b.codec == webrtc.MimeTypeAV1 {
			args = append(args, "av1")
		}
		published := false
		nativeCtx, stopNative := context.WithCancelCause(ctx)
		startup := time.AfterFunc(4*time.Second, func() { stopNative(errors.New("native capture did not produce its first frame")) })
		err = captureCommand(nativeCtx, exec.Command(b.path, args...), q, process.keyframes, func(r io.Reader) error {
			return forwardNativeVideo(r, b.codec, out, &seq, start, func() {
				startup.Stop()
				published = true
			}, func() {
				process.native.Store(true)
				out.trace.write("capture-backend", "native")
				firstFrame(w, h)
			})
		})
		startup.Stop()
		if cause := context.Cause(nativeCtx); cause != nil {
			err = cause
		}
		stopNative(nil)
		process.native.Store(false)
		if ctx.Err() != nil || errors.Is(err, context.Canceled) || *captureMode == "native" || (overlap && !out.active) {
			return err
		}
		b.native.Store(false)
		log.Printf("native video capture stopped, using FFmpeg: %v", err)
		if published {
			// Restart through the session's normal frame-boundary transition.
			return err
		}
	}
	out.pacePictures = true
	w, h := q.ffmpegCaptureSize(d, b.codec)
	ffmpegReady := func() {
		out.trace.write("capture-backend", "ffmpeg")
		firstFrame(w, h)
	}
	return captureCommand(ctx, exec.Command(*ffmpeg, q.encoderArgs(d, b.codec)...), q, nil, func(r io.Reader) error {
		switch b.codec {
		case webrtc.MimeTypeAV1:
			return forwardAV1(r, out, &seq, start, ffmpegReady)
		case webrtc.MimeTypeH265:
			return forwardHEVC(r, out, &seq, start, ffmpegReady)
		default:
			return forwardAVC(r, out, &seq, start, ffmpegReady)
		}
	})
}

// Each native access unit carries its size and capture-relative microseconds.
// The magic identifies Annex B AVC or AV1 low-overhead OBUs.
func forwardNativeVideo(in io.Reader, codec string, out rtpWriter, seq *uint16, start time.Time, publishing, ready func()) error {
	r := bufio.NewReaderSize(in, 65536)
	var header [12]byte
	if _, err := io.ReadFull(r, header[:4]); err != nil {
		return err
	}
	av1 := codec == webrtc.MimeTypeAV1
	if (av1 && string(header[:4]) != "DLA1") || (!av1 && string(header[:4]) != "DLV1") {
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
		if size < 1 || size > 32<<20 || pts > uint64((time.Hour*24*30).Microseconds()) || (!first && pts <= lastPTS) {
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
		ts := uint32(base + ((pts-firstPTS)*9+50)/100)
		var err error
		if av1 {
			err = packetizeAV1(data, ts, seq, out, first)
		} else {
			err = packetizeAVC(data, ts, seq, out, true, true)
		}
		if err != nil {
			return err
		}
		if first {
			first = false
			ready()
		}
	}
}
