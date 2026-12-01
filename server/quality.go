package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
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
	w, h := q.captureSize(d)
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

func (q Quality) captureSize(d display) (int, int) {
	ratio := 1.0
	if q.Width > 0 {
		ratio = math.Min(1, math.Min(float64(q.Width)/float64(d.width), float64(q.Height)/float64(d.height)))
	}
	w := max(2, int(math.Round(float64(d.width)*ratio/2))*2)
	h := max(2, int(math.Round(float64(d.height)*ratio/2))*2)
	return w, h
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

// Bound the burst on the network while leaving headroom for RTP overhead and
// retransmissions. The small burst keeps ordinary frames at interactive latency.
type videoPacer struct {
	bytesPerSecond int64
	next           time.Time
	timer          *time.Timer
}

func (p *videoPacer) wait(ctx context.Context, payload int) error {
	now := time.Now()
	if p.next.Before(now) {
		p.next = now
	}
	p.next = p.next.Add(time.Duration(int64(payload+80) * int64(time.Second) / p.bytesPerSecond))
	delay := p.next.Sub(now) - 2*time.Millisecond
	if delay <= 0 {
		return ctx.Err()
	}
	if p.timer == nil {
		p.timer = time.NewTimer(delay)
	} else {
		p.timer.Reset(delay)
	}
	select {
	case <-ctx.Done():
		p.timer.Stop()
		return ctx.Err()
	case <-p.timer.C:
		return nil
	}
}

// Both capture processes can start in parallel. Only the one with its gate
// open can write to the peer or advance its shared RTP clock.
type capturePublisher struct {
	ctx     context.Context
	out     rtpWriter
	clock   *videoClock
	gate    <-chan struct{}
	staged  chan<- struct{}
	handoff <-chan struct{}
	active  bool
	offset  uint32
	pacer   *videoPacer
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
	if p.pacer != nil {
		if err := p.pacer.wait(p.ctx, len(pkt.Payload)); err != nil {
			return err
		}
	}
	packet := *pkt
	p.clock.sequence++
	packet.SequenceNumber = p.clock.sequence
	packet.Timestamp += p.offset
	p.clock.timestamp = packet.Timestamp
	p.clock.started = true
	if err := p.out.WriteRTP(&packet); err != nil {
		return err
	}
	if packet.Marker {
		select {
		case <-p.handoff:
			return context.Canceled
		default:
		}
	}
	return nil
}

type videoCapture struct {
	stop         context.CancelFunc
	done         <-chan error
	ready        <-chan time.Time
	staged       <-chan struct{}
	gate         chan struct{}
	handoff      chan struct{}
	keyframes    chan struct{}
	lastKeyframe time.Time
	native       atomic.Bool
}

func (p *videoCapture) requestKeyframe() bool {
	if !p.native.Load() {
		return false
	}
	if time.Since(p.lastKeyframe) < 250*time.Millisecond {
		return true
	}
	select {
	case p.keyframes <- struct{}{}:
		p.lastKeyframe = time.Now()
	default:
	}
	return true
}

func (p *videoCapture) close() {
	p.stop()
	<-p.done
}

func (p *videoCapture) finishFrame() {
	close(p.handoff)
	timer := time.NewTimer(60 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-p.done:
		p.stop()
	case <-timer.C:
		p.close()
	}
}

func sendVideo(ctx context.Context, track *webrtc.TrackLocalStaticRTP, displays *sessionDisplays, q Quality, updates chan Quality, peerReady, keyframes <-chan struct{}) error {
	clock := new(videoClock)
	start := time.Now()
	backend := newCaptureBackend()
	begin := func(q Quality, standby, overlap bool) *videoCapture {
		child, stop := context.WithCancel(ctx)
		done := make(chan error, 1)
		ready := make(chan time.Time, 1)
		staged := make(chan struct{})
		gate := make(chan struct{})
		handoff := make(chan struct{})
		if !standby {
			close(gate)
		}
		writer := &capturePublisher{ctx: child, out: track, clock: clock, gate: gate, staged: staged, handoff: handoff,
			pacer: &videoPacer{bytesPerSecond: int64(q.Mbps) * 200000},
		}
		capture := &videoCapture{stop: stop, done: done, ready: ready, staged: staged, gate: gate, handoff: handoff, keyframes: make(chan struct{}, 1)}
		go func() { done <- backend.capture(child, writer, start, displays, q, capture, ready, overlap) }()
		return capture
	}
	// Warm up capture during ICE and DTLS without publishing before connection.
	current := begin(q, true, false)
	connectionTimer := time.NewTimer(20 * time.Second)
	select {
	case <-ctx.Done():
		connectionTimer.Stop()
		current.close()
		return ctx.Err()
	case <-connectionTimer.C:
		current.close()
		return fmt.Errorf("ICE connection timed out")
	case <-peerReady:
		connectionTimer.Stop()
		close(current.gate)
	}
	failures := 0
	for {
		if current == nil {
			current = begin(q, false, false)
		}
		select {
		case <-ctx.Done():
			current.close()
			return ctx.Err()
		case next := <-updates:
			if next == q {
				log.Print("receiver requested video refresh")
				if current.requestKeyframe() {
					continue
				}
			} else {
				log.Printf("receiver changed video settings: %dx%d, %d FPS, %d Mbps, P%d", next.Width, next.Height, next.FPS, next.Mbps, next.Preset)
			}
			q = next
		case <-keyframes:
			current.requestKeyframe()
			continue
		case <-displays.changed:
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
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(failures) * 350 * time.Millisecond):
			}
			current = nil
			// A newer target may have arrived while the encoder was down.
			select {
			case q = <-updates:
				failures = 0
			default:
			}
			continue
		}
		failures = 0
		next := begin(q, true, true)
		timer := time.NewTimer(1500 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			next.close()
			current.close()
			return ctx.Err()
		case <-next.staged:
			timer.Stop()
			current.finishFrame()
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
		current = nil
		select {
		case q = <-updates:
		default:
		}
	}
}
