package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
	"github.com/pion/webrtc/v4/pkg/media/oggreader"
)

// The viewer requests sound on an ordered channel. Capture only while enabled.
func audioChannel(ctx context.Context, dc *webrtc.DataChannel, track *webrtc.TrackLocalStaticSample) <-chan struct{} {
	changes := make(chan bool, 1)
	closed := make(chan struct{})
	ctx, stop := context.WithCancel(ctx)
	dc.OnClose(stop)
	dc.OnMessage(func(m webrtc.DataChannelMessage) {
		if !m.IsString || (string(m.Data) != "on" && string(m.Data) != "off") {
			return
		}
		select {
		case <-changes:
		default:
		}
		select {
		case changes <- string(m.Data) == "on":
		default:
		}
	})
	go func() {
		defer close(closed)
		defer stop()
		var cancel context.CancelFunc
		var done chan error
		for {
			select {
			case <-ctx.Done():
				if done != nil {
					cancel()
					<-done
				}
				return
			case on := <-changes:
				if ctx.Err() != nil {
					continue
				}
				if on && done == nil {
					cancel, done = startAudio(ctx, track)
				} else if !on && done != nil {
					cancel()
					<-done
					done = nil
				}
			case <-done:
				cancel()
				done = nil
				_ = dc.SendText("unavailable")
			}
		}
	}()
	return closed
}

func startAudio(parent context.Context, track *webrtc.TrackLocalStaticSample) (context.CancelFunc, chan error) {
	ctx, stop := context.WithCancel(parent)
	done := make(chan error, 1)
	go func() { defer stop(); done <- captureAudio(ctx, track) }()
	return stop, done
}

func captureAudio(parent context.Context, track *webrtc.TrackLocalStaticSample) error {
	ctx, stop := context.WithCancel(parent)
	defer stop()
	source := exec.CommandContext(ctx, *input, "--audio")
	source.SysProcAttr = streamingProcessAttrs()
	pcm, err := source.StdoutPipe()
	if err != nil {
		return err
	}
	defer pcm.Close()
	encoder := exec.CommandContext(ctx, *ffmpeg, "-hide_banner", "-loglevel", "error", "-probesize", "32", "-analyzeduration", "0", "-f", "wav", "-i", "pipe:0", "-ac", "2", "-ar", "48000", "-c:a", "libopus", "-application", "lowdelay", "-frame_duration", "20", "-b:a", "96k", "-page_duration", "20000", "-flush_packets", "1", "-f", "ogg", "pipe:1")
	encoder.SysProcAttr = streamingProcessAttrs()
	encoder.Stdin = pcm
	encoder.Stderr = os.Stderr
	encoded, err := encoder.StdoutPipe()
	if err != nil {
		return err
	}
	defer encoded.Close()
	if err = source.Start(); err != nil {
		return err
	}
	configureStreamingChild(source.Process.Pid)
	defer func() { stop(); source.Wait() }()
	sourceJob, err := ownEncoder(source.Process.Pid)
	if err != nil {
		return err
	}
	defer sourceJob.Close()
	if err = encoder.Start(); err != nil {
		return err
	}
	configureStreamingChild(encoder.Process.Pid)
	defer func() { stop(); encoder.Wait() }()
	encoderJob, err := ownEncoder(encoder.Process.Pid)
	if err != nil {
		return err
	}
	defer encoderJob.Close()
	reader, _, err := oggreader.NewWith(encoded)
	if err != nil {
		return fmt.Errorf("opus header: %w", err)
	}
	for {
		packet, _, err := reader.ParseNextPage()
		if err != nil {
			return err
		}
		if len(packet) == 0 || (len(packet) >= 8 && string(packet[:8]) == "OpusTags") {
			continue
		}
		if err = track.WriteSample(media.Sample{Data: packet, Duration: 20 * time.Millisecond}); err != nil {
			return err
		}
	}
}
