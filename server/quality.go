package main

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	"log"
	"math"
	"strconv"
	"time"
)

type Quality struct {
	Width      int
	Height     int
	FPS        int
	Mbps       int
	Preset     int
	HideCursor bool
}

func (q Quality) normalized() (Quality, error) {
	if q.FPS == 0 {
		q.FPS = *fps
	}
	if q.Mbps == 0 {
		q.Mbps = *mbps
	}
	if q.Preset == 0 {
		q.Preset = 2
	}
	if q.FPS < 1 || q.FPS > 120 || q.Mbps < 1 || q.Mbps > 500 || q.Preset < 1 || q.Preset > 3 || q.Width < 0 || q.Height < 0 || q.Width > 8192 || q.Height > 8192 || (q.Width == 0) != (q.Height == 0) || (q.Width != 0 && (q.Width < 160 || q.Height < 90)) {
		return q, fmt.Errorf("invalid stream settings")
	}
	return q, nil
}

type display struct {
	handle        uint64
	width, height int
}

func (q Quality) args(d display) []string {
	cursor := 1
	if q.HideCursor {
		cursor = 0
	}
	source := fmt.Sprintf("gfxcapture=hmonitor=%d:max_framerate=%d:capture_cursor=%d", d.handle, q.FPS, cursor)
	ratio := 1.0
	if q.Width > 0 {
		ratio = math.Min(1, math.Min(float64(q.Width)/float64(d.width), float64(q.Height)/float64(d.height)))
	}
	w := max(2, int(math.Round(float64(d.width)*ratio/2))*2)
	h := max(2, int(math.Round(float64(d.height)*ratio/2))*2)
	source += fmt.Sprintf(":width=%d:height=%d:resize_mode=scale_aspect:dup_frames=1", w, h)
	// Fill missed capture intervals at the requested cadence before encoding.
	args := []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", source,
		"-r", strconv.Itoa(q.FPS), "-fps_mode", "cfr", "-delay", "0"}
	rate := strconv.Itoa(q.Mbps) + "M"
	bufferFrames := 1
	if q.Preset == 3 {
		// Let complex updates borrow an extra frame of rate-control budget.
		// Spatial AQ works within the current picture and needs no lookahead.
		bufferFrames = 2
		args = append(args, "-spatial-aq", "1")
	}
	return append(args, "-an", "-c:v", "h264_nvenc", "-preset", fmt.Sprintf("p%d", q.Preset), "-tune", "ull", "-profile:v", "baseline", "-bf", "0", "-rc-lookahead", "0", "-rc", "vbr", "-b:v", rate, "-maxrate", rate, "-bufsize", fmt.Sprintf("%dk", bufferFrames*q.Mbps*1000/q.FPS), "-g", strconv.Itoa(q.FPS), "-zerolatency", "1", "-flush_packets", "1", "-flvflags", "no_duration_filesize", "-f", "flv", "pipe:1")
}
func qualityChannel(ctx context.Context, dc *webrtc.DataChannel, last Quality, updates chan Quality) {
	dc.OnMessage(func(m webrtc.DataChannelMessage) {
		var message struct {
			Quality
			Refresh *bool
		}
		if !m.IsString || len(m.Data) > 512 || json.Unmarshal(m.Data, &message) != nil {
			return
		}
		q, err := message.Quality.normalized()
		if err != nil {
			return
		}
		q = limitQuality(ctx, q)
		if q == last && message.Refresh != nil && !*message.Refresh {
			return
		}
		last = q
		select {
		case <-updates:
		default:
		}
		select {
		case updates <- q:
		default:
		}
	})
}

type videoClock struct {
	sequence  uint16
	timestamp uint32
	started   bool
}

// Both capture processes can start in parallel. Only the one with its gate
// open can write to the peer or advance its shared RTP clock.
type capturePublisher struct {
	ctx    context.Context
	out    rtpWriter
	clock  *videoClock
	gate   <-chan struct{}
	staged chan<- struct{}
	active bool
	offset uint32
}

func (p *capturePublisher) WriteRTP(pkt *rtp.Packet) error {
	if !p.active {
		close(p.staged)
		select {
		case <-p.ctx.Done():
			return p.ctx.Err()
		case <-p.gate:
		}
		p.active = true
		if p.clock.started && int32(pkt.Timestamp-p.clock.timestamp) <= 0 {
			p.offset = p.clock.timestamp + 1 - pkt.Timestamp
		}
	}
	packet := *pkt
	p.clock.sequence++
	packet.SequenceNumber = p.clock.sequence
	packet.Timestamp += p.offset
	p.clock.timestamp = packet.Timestamp
	p.clock.started = true
	return p.out.WriteRTP(&packet)
}

type videoCapture struct {
	stop   context.CancelFunc
	done   <-chan error
	ready  <-chan time.Time
	staged <-chan struct{}
	gate   chan struct{}
}

func (p *videoCapture) close() {
	p.stop()
	<-p.done
}

func sendVideo(ctx context.Context, track *webrtc.TrackLocalStaticRTP, displays *sessionDisplays, q Quality, updates chan Quality) error {
	clock := new(videoClock)
	start := time.Now()
	begin := func(q Quality, standby bool) *videoCapture {
		child, stop := context.WithCancel(ctx)
		done := make(chan error, 1)
		ready := make(chan time.Time, 1)
		staged := make(chan struct{})
		gate := make(chan struct{})
		if !standby {
			close(gate)
		}
		writer := &capturePublisher{ctx: child, out: track, clock: clock, gate: gate, staged: staged}
		go func() { done <- capture(child, writer, start, displays, q, ready) }()
		return &videoCapture{stop: stop, done: done, ready: ready, staged: staged, gate: gate}
	}
	failures := 0
	var current *videoCapture
	for {
		if current == nil {
			current = begin(q, false)
		}
		select {
		case <-ctx.Done():
			current.close()
			return ctx.Err()
		case next := <-updates:
			if next == q {
				log.Print("receiver requested video refresh")
			} else {
				log.Printf("receiver changed video settings: %dx%d, %d FPS, %d Mbps, P%d", next.Width, next.Height, next.FPS, next.Mbps, next.Preset)
			}
			current.close()
			q = next
			failures = 0
		case <-displays.changed:
			failures = 0
			next := begin(q, true)
			timer := time.NewTimer(1500 * time.Millisecond)
			select {
			case <-ctx.Done():
				timer.Stop()
				next.close()
				current.close()
				return ctx.Err()
			case <-next.staged:
				timer.Stop()
				current.close()
				close(next.gate)
				current = next
				continue
			case <-current.done:
				timer.Stop()
				current.stop()
				close(next.gate)
				current = next
				continue
			case <-next.done:
				timer.Stop()
				next.stop()
			case <-timer.C:
				next.close()
			}
			// Some GPUs cannot briefly run an extra encoder.
			current.close()
		case err := <-current.done:
			current.stop()
			if ctx.Err() != nil {
				return ctx.Err()
			}
			select {
			case firstFrame := <-current.ready:
				if time.Since(firstFrame) >= 10*time.Second {
					failures = 0
				}
			default:
			}
			failures++
			log.Printf("capture stopped (attempt %d): %v", failures, err)
			if failures >= 4 {
				return fmt.Errorf("capture recovery exhausted")
			}
		}
		current = nil
		if failures > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(failures) * 350 * time.Millisecond):
			}
		}
		// A newer target may have arrived while the old encoder was exiting.
		select {
		case q = <-updates:
			failures = 0
		default:
		}
	}
}
