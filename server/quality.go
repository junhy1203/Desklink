package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"strconv"
	"sync"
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
	return q.encoderArgs(d, webrtc.MimeTypeH264)
}

func (q Quality) encoderArgs(d display, codec string) []string {
	cursor := 1
	if q.HideCursor {
		cursor = 0
	}
	source := fmt.Sprintf("gfxcapture=hmonitor=%d:max_framerate=%d:capture_cursor=%d", d.handle, q.FPS, cursor)
	w, h := q.captureSize(d)
	if codec != webrtc.MimeTypeH264 && min(w, h) < 144 {
		scale := 144.0 / float64(min(w, h))
		w, h = int(math.Ceil(float64(w)*scale/2))*2, int(math.Ceil(float64(h)*scale/2))*2
	}
	source += fmt.Sprintf(":width=%d:height=%d:resize_mode=scale_aspect:dup_frames=1", w, h)
	// Fill missed capture intervals at the requested cadence before encoding.
	args := []string{"-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", source,
		"-r", strconv.Itoa(q.FPS), "-fps_mode", "cfr", "-delay", "0"}
	rate := strconv.Itoa(q.Mbps) + "M"
	bufferFrames := 1
	if q.Preset == 3 || codec != webrtc.MimeTypeH264 {
		// Let complex updates borrow an extra frame of rate-control budget.
		// Spatial AQ works within the current picture and needs no lookahead.
		bufferFrames = 2
		args = append(args, "-spatial-aq", "1")
	}
	switch codec {
	case webrtc.MimeTypeAV1:
		args = append(args, "-an", "-c:v", "av1_nvenc")
	case webrtc.MimeTypeH265:
		args = append(args, "-an", "-c:v", "hevc_nvenc", "-profile:v", "main")
	default:
		args = append(args, "-an", "-c:v", "h264_nvenc", "-profile:v", "baseline")
	}
	args = append(args, "-preset", fmt.Sprintf("p%d", q.Preset), "-tune", "ull", "-bf", "0", "-rc-lookahead", "0", "-rc", "vbr", "-b:v", rate, "-maxrate", rate, "-bufsize", fmt.Sprintf("%dk", bufferFrames*q.Mbps*1000/q.FPS), "-g", strconv.Itoa(q.FPS), "-zerolatency", "1", "-flush_packets", "1")
	if codec == webrtc.MimeTypeAV1 {
		return append(args, "-f", "ivf", "pipe:1")
	}
	return append(args, "-flvflags", "no_duration_filesize", "-f", "flv", "pipe:1")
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

type videoFrameDelay struct {
	timestamp uint32
	due       time.Time
	behind    time.Time
	reported  time.Time
}

func (d *videoFrameDelay) growing(now time.Time, timestamp uint32) bool {
	if !d.due.IsZero() && timestamp == d.timestamp {
		return false // Other RTP packets of the same picture.
	}
	if d.due.IsZero() {
		d.due = now // Start when publication begins, excluding ICE or standby time.
	} else {
		d.due = d.due.Add(time.Duration(int32(timestamp-d.timestamp)) * time.Second / 90000)
		if d.due.After(now) {
			d.due = now // A frame that caught up becomes the new reference.
		}
	}
	d.timestamp = timestamp
	if now.Sub(d.due) < 100*time.Millisecond {
		d.behind = time.Time{}
		return false
	}
	if d.behind.IsZero() {
		d.behind = now
		return false
	}
	if now.Sub(d.behind) < 250*time.Millisecond || now.Sub(d.reported) < 2*time.Second {
		return false
	}
	d.reported = now
	return true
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

type captureBoundary struct {
	mu       sync.Mutex
	inFrame  bool
	stopping bool
}

func (b *captureBoundary) begin() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopping {
		return false
	}
	b.inFrame = true
	return true
}

func (b *captureBoundary) complete() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.inFrame = false
	return b.stopping
}

func (b *captureBoundary) stopAfterFrame() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.stopping = true
	return !b.inFrame
}

// Both capture processes can start in parallel. Only the one with its gate
// open can write to the peer or advance its shared RTP clock.
type capturePublisher struct {
	ctx        context.Context
	out        rtpWriter
	clock      *videoClock
	gate       <-chan struct{}
	staged     chan<- struct{}
	boundary   *captureBoundary
	active     bool
	inFrame    bool
	offset     uint32
	frameTicks uint32
	pacer      *videoPacer
	delay      videoFrameDelay
	lagged     chan<- struct{}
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
		step := max(1, p.frameTicks)
		if p.clock.started && int32(pkt.Timestamp-p.clock.timestamp) < int32(step) {
			p.offset = p.clock.timestamp + step - pkt.Timestamp
		}
	}
	if p.boundary != nil && !p.inFrame {
		if !p.boundary.begin() {
			return context.Canceled
		}
		p.inFrame = true
	}
	if p.lagged != nil && p.delay.growing(time.Now(), pkt.Timestamp) {
		select {
		case p.lagged <- struct{}{}:
		default:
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
	if packet.Marker && p.boundary != nil {
		p.inFrame = false
		if p.boundary.complete() {
			return context.Canceled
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
	boundary     *captureBoundary
	keyframes    chan struct{}
	lagged       <-chan struct{}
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
	// Stop immediately between pictures. An in-flight picture must publish its
	// last fragment before the new encoder starts using the shared RTP clock.
	if p.boundary.stopAfterFrame() {
		p.close()
		return
	}
	<-p.done
	p.stop()
}

type keyframeRecovery struct {
	firstRequest time.Time
	lastRestart  time.Time
}

func (r *keyframeRecovery) shouldRestart(now time.Time) bool {
	sinceFirst := now.Sub(r.firstRequest)
	if r.firstRequest.IsZero() || sinceFirst > 4*time.Second {
		r.firstRequest = now
		return false
	}
	// FFmpeg emits an IDR about once a second. Give it time to reach the
	// receiver before starting a second capture for persistent requests.
	return sinceFirst >= 1200*time.Millisecond && now.Sub(r.lastRestart) >= 15*time.Second
}

func sendVideo(ctx context.Context, track *webrtc.TrackLocalStaticRTP, displays *sessionDisplays, q Quality, updates chan Quality, peerReady, keyframes <-chan struct{}, online bool, codec string) error {
	clock := new(videoClock)
	start := time.Now()
	recovery := keyframeRecovery{lastRestart: start}
	backend := newCaptureBackend(codec)
	bytesPerMegabit := int64(200000)
	if online {
		// Pace internet streams at 125% of the video target before packet overhead.
		bytesPerMegabit = 156250
	}
	begin := func(q Quality, standby, overlap bool) *videoCapture {
		child, stop := context.WithCancel(ctx)
		done := make(chan error, 1)
		ready := make(chan time.Time, 1)
		staged := make(chan struct{})
		gate := make(chan struct{})
		boundary := new(captureBoundary)
		lagged := make(chan struct{}, 1)
		if !standby {
			close(gate)
		}
		writer := &capturePublisher{ctx: child, out: track, clock: clock, gate: gate, staged: staged, boundary: boundary, frameTicks: uint32(90000 / q.FPS),
			pacer: &videoPacer{bytesPerSecond: int64(q.Mbps) * bytesPerMegabit}, lagged: lagged,
		}
		capture := &videoCapture{stop: stop, done: done, ready: ready, staged: staged, gate: gate, boundary: boundary, keyframes: make(chan struct{}, 1), lagged: lagged}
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
	var lastCatchUp time.Time
	for {
		if current == nil {
			recovery = keyframeRecovery{lastRestart: time.Now()}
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
			lighter := next.Preset < q.Preset || next.FPS < q.FPS
			q = next
			if lighter {
				current.finishFrame()
				current = nil
				continue
			}
		case <-keyframes:
			if current.requestKeyframe() || !recovery.shouldRestart(time.Now()) {
				continue
			}
			log.Print("receiver still needs a video keyframe; refreshing capture")
		case <-current.lagged:
			if time.Since(lastCatchUp) < 8*time.Second {
				continue
			}
			lastCatchUp = time.Now()
			log.Print("video capture fell behind; switching to a fresh capture")
			current.finishFrame()
			current = nil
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
		recovery = keyframeRecovery{lastRestart: time.Now()}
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
