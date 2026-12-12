package main

import (
	"context"
	"encoding/json"
	"errors"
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

// Playout is a receiver preference. Keep it out of encoder comparisons so a
// change to the compositor's queue never restarts capture.
type initialVideoQuality struct {
	Quality
	PlayoutDelayMs *int
}

func setPlayoutLimit(limit *atomic.Uint32, ms *int) {
	if ms != nil && *ms >= 0 && *ms <= 200 && *ms%10 == 0 {
		limit.Store(uint32(*ms / 10))
	}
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
	w, h := q.ffmpegCaptureSize(d, codec)
	source += fmt.Sprintf(":width=%d:height=%d:resize_mode=scale_aspect:dup_frames=1", w, h)
	// Keep supplying the last texture when the desktop is still, and use the
	// configured rate for the output clock regardless of WGC's refresh rate.
	// Pull the WGC texture directly into the encoder's filter graph. Using
	// a lavfi input device wraps it as a packet and schedules a demuxer and
	// decoder before passing the same texture to a second filter graph.
	frameRate := strconv.Itoa(q.FPS)
	args := []string{"-nostdin", "-hide_banner", "-loglevel", "error",
		"-filter_complex", source + "[desktop]", "-map", "[desktop]",
		"-r", frameRate, "-enc_time_base", "1:" + frameRate, "-fps_mode", "cfr", "-delay", "0"}
	return q.encoderOutputArgs(args, codec)
}

func (q Quality) encoderOutputArgs(args []string, codec string) []string {
	rate := strconv.Itoa(q.Mbps) + "M"
	bufferFrames := 1
	if q.Preset == 3 || codec != webrtc.MimeTypeH264 {
		// Spatial AQ works within the current picture and needs no lookahead.
		args = append(args, "-spatial-aq", "1")
		// Keep the AV1 speed preset's budget to one frame so short bursts of
		// motion cannot borrow a second frame's worth of bits.
		if codec != webrtc.MimeTypeAV1 || q.Preset != 1 {
			bufferFrames = 2
		}
	}
	switch codec {
	case webrtc.MimeTypeAV1:
		args = append(args, "-an", "-c:v", "av1_nvenc")
	case webrtc.MimeTypeH265:
		args = append(args, "-an", "-c:v", "hevc_nvenc", "-profile:v", "main")
	default:
		args = append(args, "-an", "-c:v", "h264_nvenc", "-profile:v", "baseline")
	}
	args = append(args, "-preset", fmt.Sprintf("p%d", q.Preset), "-tune", "ull", "-bf", "0", "-rc-lookahead", "0", "-rc", "vbr", "-b:v", rate, "-maxrate", rate, "-bufsize", fmt.Sprintf("%dk", bufferFrames*q.Mbps*1000/q.FPS),
		"-g", strconv.Itoa(q.FPS), "-forced-idr", "1", "-force_key_frames", "expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+0.5))", "-zerolatency", "1", "-flush_packets", "1")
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

func (q Quality) ffmpegCaptureSize(d display, codec string) (int, int) {
	w, h := q.captureSize(d)
	if codec != webrtc.MimeTypeH264 && min(w, h) < 144 {
		scale := 144.0 / float64(min(w, h))
		w, h = int(math.Ceil(float64(w)*scale/2))*2, int(math.Ceil(float64(h)*scale/2))*2
	}
	return w, h
}

func qualityChannel(ctx context.Context, dc *webrtc.DataChannel, last Quality, updates chan Quality, keyframes chan struct{}, playoutMax *atomic.Uint32, trace *videoDiagnostics, test *deviceTestControl, transport *webrtc.ICETransport) {
	dc.OnOpen(func() {
		if test != nil && trace != nil {
			test.attach(ctx, dc, trace)
		}
		if transport != nil {
			go reportNetworkRate(ctx, dc, transport)
		}
	})
	dc.OnMessage(func(m webrtc.DataChannelMessage) {
		var message struct {
			Quality
			Refresh        *bool
			Restart        bool
			PlayoutDelayMs *int
			VideoStats     *viewerVideoSample
			DeviceTestAck  *string
		}
		if !m.IsString || len(m.Data) > videoDiagnosticsMessageLimit || json.Unmarshal(m.Data, &message) != nil {
			return
		}
		if len(m.Data) > 512 && message.VideoStats == nil {
			return
		}
		if message.DeviceTestAck != nil {
			if test != nil {
				test.acknowledge(dc, *message.DeviceTestAck)
			}
			return
		}
		if sample := message.VideoStats; sample != nil {
			if trace != nil && sample.valid() {
				sample.receivedAt = time.Now()
				trace.viewer.Store(sample)
			}
			return
		}
		q, err := message.Quality.normalized()
		if err != nil {
			return
		}
		setPlayoutLimit(playoutMax, message.PlayoutDelayMs)
		if q == last && !message.Restart {
			if message.Refresh == nil || *message.Refresh {
				select {
				case keyframes <- struct{}{}:
				default:
				}
			}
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

func reportNetworkRate(ctx context.Context, dc *webrtc.DataChannel, transport *webrtc.ICETransport) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	var previous webrtc.ICECandidatePairStats
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if dc.ReadyState() != webrtc.DataChannelStateOpen {
				return
			}
			current, ok := transport.GetSelectedCandidatePairStats()
			if !ok {
				previous = webrtc.ICECandidatePairStats{}
				continue
			}
			if previous.LocalCandidateID == current.LocalCandidateID && previous.RemoteCandidateID == current.RemoteCandidateID &&
				current.Timestamp > previous.Timestamp && current.BytesSent >= previous.BytesSent && dc.BufferedAmount() < 2048 {
				mbps := float64(current.BytesSent-previous.BytesSent) * 0.008 / float64(current.Timestamp-previous.Timestamp)
				_ = dc.SendText("network-send-mbps:" + strconv.FormatFloat(mbps, 'f', 1, 64))
			}
			previous = current
		}
	}
}

type videoClock struct {
	sequence  uint16
	timestamp uint32
	started   bool
}

const videoPlayoutDelayURI = "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay"

// Bound the burst on the network while leaving headroom for RTP overhead and
// retransmissions. The small burst keeps ordinary frames at interactive latency.
type videoPacer struct {
	bytesPerSecond int64
	frameRate      int64
	remainingWire  int64
	largePicture   bool
	smoothDirect   bool
	pictureStart   bool
	avoidBursts    bool
	relayed        bool
	next           time.Time
	peakNext       time.Time
	frameCredit    time.Duration
	recovering     bool
	lateWakeUntil  time.Time
	timer          *time.Timer
	waitableTimer  *videoWaitableTimer
	triedWaitable  bool
	clock          videoPacerClock
	frameDeadline  time.Time
}

const (
	videoPacketOverhead  = 80
	videoPacketWireBytes = 1188 + videoPacketOverhead
	recoveryBurstBytes   = 16 * videoPacketWireBytes
	directRecoveryBytes  = 12 * videoPacketWireBytes
	spreadBurstBytes     = 4 * videoPacketWireBytes
	spreadBatchInterval  = 750 * time.Microsecond
	pacerLateWake        = 500 * time.Microsecond
	pacerBatchHold       = time.Second
)

// Only borrow a frame's idle time while recent receiver reports confirm
// delivery. The RTCP reader is the single writer; the publisher samples the
// deadline once per picture. Missing feedback expires the faster mode.
type videoPacingFeedback struct {
	healthyUntil atomic.Int64
	lossUntil    atomic.Int64
	repairUntil  atomic.Int64
	parityBytes  atomic.Uint32
	relayed      atomic.Bool
	pauseParity  bool
}

func (f *videoPacingFeedback) observe(now time.Time, loss bool) {
	if loss {
		f.lossUntil.Store(now.Add(5 * time.Second).UnixMilli())
		f.healthyUntil.Store(0)
		if !f.pauseParity {
			f.repairUntil.Store(now.Add(3 * time.Second).UnixMilli())
		}
	} else if now.UnixMilli() >= f.lossUntil.Load() {
		f.healthyUntil.Store(now.Add(3 * time.Second).UnixMilli())
	}
}

func (f *videoPacingFeedback) receiverReport(now time.Time, fractionLost uint8) {
	// RTCP encodes interval loss in units of 1/256. Extra parity improved
	// assembly at 0.27–1% but increased display delay at sustained 5% loss.
	// Withdraw it above ~3%, and require a report below ~1.6% to resume.
	if fractionLost >= 8 {
		f.pauseParity = true
		f.repairUntil.Store(0)
	} else if fractionLost <= 4 {
		f.pauseParity = false
	}
	f.observe(now, fractionLost != 0)
}

func (p *videoPacer) beginFrame(period time.Duration, healthy, recovering bool, wireBytes int64) {
	p.frameRate = 0
	p.remainingWire = wireBytes
	p.recovering = recovering
	p.frameCredit = 0
	p.largePicture = p.avoidBursts && wireBytes >= 192*videoPacketWireBytes
	// A busy direct AV1 stream can hit the wire rate even before any
	// receiver report. Keep the same schedule across late timer wakeups.
	p.smoothDirect = p.avoidBursts && !p.relayed && wireBytes >= 128*videoPacketWireBytes
	p.pictureStart = true
	spreadWindow := time.Duration(0)
	if recovering {
		spreadWindow = period / 2
	} else if p.avoidBursts {
		spreadWindow = period / 3
	}
	if p.relayed && p.avoidBursts {
		// Give the relay more time to drain large pictures. Bound the extra
		// spread even at low FPS.
		relayWindow := period / 2
		if recovering {
			relayWindow = period * 3 / 4
		}
		spreadWindow = min(relayWindow, spreadWindow+3*time.Millisecond)
	}
	if p.largePicture {
		// A large picture can fill several driver batches on a fast-clock
		// sender. Distribute it within its own period and leave time for a
		// delayed wakeup or repair traffic before the next picture.
		spreadWindow = max(spreadWindow, period*2/3)
		if recovering {
			spreadWindow = max(spreadWindow, period*3/4)
		}
	}
	if wireBytes > spreadBurstBytes && spreadWindow > 0 {
		// Keep the configured wire rate when the picture already needs the
		// whole spread window. Never delay it beyond this window on purpose.
		rate := wireBytes * int64(time.Second) / int64(spreadWindow)
		if rate < p.bytesPerSecond {
			p.frameRate = rate
		}
	}
	if healthy && !recovering && !p.avoidBursts {
		// Bound the extra bytes released early, including on large IDRs.
		p.frameCredit = min(period*3/4, time.Duration(24*1024)*time.Second/time.Duration(p.bytesPerSecond))
	}
}

// Only coalesce packets that are actually left in this picture. A short
// final batch must not wait for bytes from the next picture. Keep the
// packet's own deadline and both rate limits intact.
func (p *videoPacer) batchWait(extra time.Duration, rate int64) time.Duration {
	if p.remainingWire <= 0 { // No advance size information (e.g. streaming H.264).
		return extra
	}
	return min(extra, time.Duration((p.remainingWire*int64(time.Second)+rate-1)/rate))
}

func (p *videoPacer) delay(now time.Time, payload int, marker bool) time.Duration {
	if p.remainingWire > 0 {
		p.remainingWire -= int64(payload + videoPacketOverhead)
	}
	late := now.Before(p.lateWakeUntil)
	largerBatch := p.smoothDirect || (p.frameRate > 0 && (p.largePicture || p.relayed || late))
	if p.next.Before(now) && (!largerBatch || p.pictureStart) {
		p.next = now
	}
	p.pictureStart = false
	rate := p.bytesPerSecond
	if p.frameRate > 0 {
		rate = p.frameRate
	}
	spacing := time.Duration(int64(payload+videoPacketOverhead) * int64(time.Second) / rate)
	p.next = p.next.Add(spacing)
	burst := 2 * time.Millisecond
	batchPackets := 7
	burstBudget := recoveryBurstBytes
	if (p.smoothDirect && !late) || ((p.avoidBursts || largerBatch) && p.recovering && !p.relayed) {
		// Keep the direct recovery cap even at full wire rate. Only a
		// loss-free stream on a coarse timer may use all 16 catch-up slots.
		burstBudget = directRecoveryBytes
	}
	if largerBatch {
		// Sub-ms sleeps can resume well after their deadlines under load.
		// At higher rates let one wakeup cover a larger batch at the same
		// average rate. Reserve space for the packet that triggered the wait.
		burst = min(burst,
			max(spreadBatchInterval, spreadBurstBytes*time.Second/time.Duration(rate)),
			time.Duration(burstBudget-videoPacketWireBytes)*time.Second/time.Duration(rate))
		if p.smoothDirect {
			// Aim for half the catch-up budget. The remaining slots absorb
			// scheduler jitter without changing the sustained wire rate.
			target := directRecoveryBytes / 2
			if !p.largePicture && p.frameRate > 0 {
				target = spreadBurstBytes
			}
			burst = min(burst, time.Duration(target)*time.Second/time.Duration(rate))
		}
	} else if p.recovering || p.avoidBursts {
		// A time-only allowance grows to tens of datagrams at high rates.
		// Count the packet that wakes after a late wait during AV1 recovery.
		if p.avoidBursts && p.recovering {
			burstBudget -= videoPacketWireBytes
		}
		burst = min(burst, time.Duration(burstBudget)*time.Second/time.Duration(p.bytesPerSecond))
	}
	if p.frameRate > 0 && !largerBatch {
		burst = min(burst, spreadBurstBytes*time.Second/time.Duration(rate))
		batchPackets = 3
	}
	delay := p.next.Sub(now) - burst - p.frameCredit
	if p.frameCredit > 0 {
		// Repay all bytes at the original sustained rate while limiting
		// the short burst to four times that rate in sub-ms batches.
		if p.peakNext.Before(now) {
			p.peakNext = now
		}
		spacing /= 4
		p.peakNext = p.peakNext.Add(spacing)
		delay = max(delay, p.peakNext.Sub(now)-500*time.Microsecond)
	}
	if delay > 0 && !marker {
		// Wait for the rest of the batch to become eligible. Never add
		// batch time to the last packet, which completes the picture.
		if largerBatch {
			delay += p.batchWait(min(spreadBatchInterval, max(0, burst-spacing)), rate)
		} else if spacing <= 500*time.Microsecond {
			delay += p.batchWait(min(time.Millisecond, time.Duration(batchPackets)*spacing), rate)
		}
	}
	if largerBatch {
		// Keep the frame's original schedule across delayed wakeups. Resetting
		// it after every wait accumulates scheduler overhead on every batch.
		// Bound catch-up separately at the existing wire rate and byte burst.
		if p.peakNext.Before(now) {
			p.peakNext = now
		}
		peakSpacing := time.Duration(int64(payload+videoPacketOverhead) * int64(time.Second) / p.bytesPerSecond)
		p.peakNext = p.peakNext.Add(peakSpacing)
		peakBurst := time.Duration(int64(burstBudget-videoPacketWireBytes) * int64(time.Second) / p.bytesPerSecond)
		peakDelay := p.peakNext.Sub(now) - peakBurst
		if peakDelay > 0 && !marker && !p.smoothDirect {
			peakDelay += p.batchWait(min(spreadBatchInterval, 7*peakSpacing), p.bytesPerSecond)
		}
		delay = max(delay, peakDelay)
	}
	return delay
}

func (p *videoPacer) recordWakeup(deadline, woke time.Time) {
	if woke.Sub(deadline) >= pacerLateWake {
		p.lateWakeUntil = woke.Add(pacerBatchHold)
	}
}

func (p *videoPacer) wait(ctx context.Context, payload int, marker bool) (time.Duration, error) {
	now := p.clock.now()
	delay := p.delay(now, payload, marker)
	if delay <= 0 {
		return 0, ctx.Err()
	}
	return delay, p.waitUntil(ctx, now.Add(delay), delay)
}

func (p *videoPacer) pictureDeadline(now time.Time, period time.Duration) time.Time {
	// FFmpeg can emit repeated frames together when its input refresh is slower
	// than the selected frame rate. Keep the deadline sequence on the output
	// clock and re-anchor after a full missed period to prevent catch-up bursts.
	if p.frameDeadline.IsZero() || now.Sub(p.frameDeadline) >= period {
		p.frameDeadline = now
	}
	deadline := p.frameDeadline
	p.frameDeadline = deadline.Add(period)
	return deadline
}

func (p *videoPacer) waitUntil(ctx context.Context, deadline time.Time, delay time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if (p.avoidBursts || p.recovering) && delay <= 2*time.Millisecond {
		if !p.triedWaitable {
			p.triedWaitable = true
			p.waitableTimer = newVideoWaitableTimer(ctx)
		}
		if p.waitableTimer != nil {
			if p.waitableTimer.waitUntil(deadline, p.clock.now) {
				p.recordWakeup(deadline, p.clock.now())
				return ctx.Err()
			}
			p.waitableTimer.close()
			p.waitableTimer = nil
		}
	}
	remaining := deadline.Sub(p.clock.now())
	if p.timer == nil {
		p.timer = time.NewTimer(remaining)
	} else {
		p.timer.Reset(remaining)
	}
	select {
	case <-ctx.Done():
		p.timer.Stop()
		return ctx.Err()
	case <-p.timer.C:
		if p.avoidBursts || p.recovering {
			p.recordWakeup(deadline, p.clock.now())
		}
		return nil
	}
}

func (p *videoPacer) close() {
	if p.waitableTimer != nil {
		p.waitableTimer.close()
	}
	if p.timer != nil {
		p.timer.Stop()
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
	ctx              context.Context
	out              rtpWriter
	clock            *videoClock
	gate             <-chan struct{}
	staged           chan<- struct{}
	boundary         *captureBoundary
	active           bool
	inFrame          bool
	offset           uint32
	frameTicks       uint32
	framePeriod      time.Duration
	pacePictures     bool
	pacer            *videoPacer
	pacingFeedback   *videoPacingFeedback
	playoutExtension uint8
	playoutMax       *atomic.Uint32
	playoutLimit     byte
	started          time.Time
	lastFrame        *atomic.Int64
	writeStarted     *atomic.Int64
	trace            *videoDiagnostics
	frameBytes       uint64
	frameWireBytes   int64
	frameStart       time.Time
	previousEnd      time.Time
	framePublish     framePublishSample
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
	if p.playoutExtension != 0 && !p.inFrame {
		p.playoutLimit = byte(p.playoutMax.Load())
	}
	if p.boundary != nil && !p.inFrame {
		if !p.boundary.begin() {
			return context.Canceled
		}
		p.inFrame = true
		period := p.framePeriod
		if p.pacePictures {
			now := p.pacer.clock.now()
			deadline := p.pacer.pictureDeadline(now, period)
			if delay := deadline.Sub(now); delay > 0 {
				if err := p.pacer.waitUntil(p.ctx, deadline, delay); err != nil {
					return err
				}
			}
		}
		if p.pacingFeedback != nil {
			now := time.Now().UnixMilli()
			p.pacer.relayed = p.pacingFeedback.relayed.Load()
			p.pacer.beginFrame(period,
				p.pacingFeedback.healthyUntil.Load() > now, p.pacingFeedback.lossUntil.Load() > now, p.frameWireBytes)
		}
		if p.trace != nil {
			if p.pacer != nil && p.pacer.frameRate > 0 {
				p.trace.spreadFrames.Add(1)
			}
			p.frameStart = time.Now()
			p.framePublish = framePublishSample{framePeriod: period}
			if !p.previousEnd.IsZero() {
				recordPeak(&p.trace.supplyGap, p.frameStart.Sub(p.previousEnd))
			}
			p.trace.generated.Add(1)
		}
	}
	if p.pacer != nil {
		var beforeWait time.Time
		if p.trace != nil {
			beforeWait = time.Now()
		}
		delay, err := p.pacer.wait(p.ctx, len(pkt.Payload), pkt.Marker)
		if err != nil {
			return err
		}
		if p.trace != nil && delay > 0 {
			wait := time.Since(beforeWait)
			p.framePublish.pacerWaits++
			p.framePublish.pacerWait += wait
			p.framePublish.pacerScheduled += delay
			p.framePublish.pacerOvershoot = max(p.framePublish.pacerOvershoot, wait-delay)
		}
	}
	packet := *pkt
	if p.playoutExtension != 0 {
		// The extension encodes minimum and maximum delay in 10 ms units.
		if err := packet.SetExtension(p.playoutExtension, []byte{0, 0, p.playoutLimit}); err != nil {
			return err
		}
	}
	p.clock.sequence++
	packet.SequenceNumber = p.clock.sequence
	packet.Timestamp += p.offset
	p.clock.timestamp = packet.Timestamp
	p.clock.started = true
	var beforeWrite time.Time
	if p.trace != nil {
		beforeWrite = time.Now()
	}
	if p.writeStarted != nil {
		p.writeStarted.Store(int64(time.Since(p.started)) + 1)
	}
	err := p.out.WriteRTP(&packet)
	if p.writeStarted != nil {
		p.writeStarted.Store(0)
	}
	if err != nil {
		return err
	}
	if p.trace != nil {
		write := time.Since(beforeWrite)
		p.framePublish.packets++
		p.framePublish.rtpWrite += write
		if write > p.framePublish.longestRTPWrite {
			p.framePublish.longestRTPWrite = write
			p.framePublish.longestWriteAt = beforeWrite
			p.framePublish.longestWriteSequence = packet.SequenceNumber
			p.framePublish.rtpTimestamp = packet.Timestamp
		}
	}
	if p.pacingFeedback != nil && p.pacingFeedback.parityBytes.Load() != 0 {
		debt := time.Duration(p.pacingFeedback.parityBytes.Swap(0)) * time.Second / time.Duration(p.pacer.bytesPerSecond)
		p.pacer.next = p.pacer.next.Add(debt)
	}
	if p.trace != nil {
		p.frameBytes += uint64(len(packet.Payload))
		if packet.Marker {
			p.previousEnd = time.Now()
			if !p.frameStart.IsZero() {
				p.framePublish.elapsed = p.previousEnd.Sub(p.frameStart)
				p.framePublish.bytes = p.frameBytes
				p.trace.recordPublish(p.framePublish)
			}
			p.trace.published(p.frameBytes, p.framePeriod)
			p.frameBytes = 0
		}
	}
	if packet.Marker && p.lastFrame != nil {
		// Zero means nothing has been published, even if the platform clock
		// still reads the startup tick when the first packet completes.
		p.lastFrame.Store(int64(time.Since(p.started)) + 1)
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
	stop           context.CancelFunc
	abortTransport func(time.Duration)
	sessionStart   time.Time
	done           <-chan error
	ready          <-chan time.Time
	staged         <-chan struct{}
	gate           chan struct{}
	boundary       *captureBoundary
	keyframes      chan struct{}
	native         atomic.Bool
	activated      time.Time
	lastFrame      atomic.Int64
	writeStarted   atomic.Int64
	framePeriod    time.Duration
	quality        Quality
	uac            uacCaptureTarget
	refreshStarted chan struct{}
}

func (p *videoCapture) activate() {
	p.activated = time.Now()
	close(p.gate)
}

func (p *videoCapture) stalled(now, start time.Time) bool {
	initial, subsequent := 5*time.Second, 750*time.Millisecond
	if p.uac.exe != "" {
		// Allow the secure worker to report its first-frame or pipe error
		// before the general video watchdog tries to restart the capture.
		initial, subsequent = 8*time.Second, 1750*time.Millisecond
	}
	if progress := p.lastFrame.Load(); progress > 0 {
		return now.Sub(start.Add(time.Duration(progress-1))) >= max(subsequent, 3*p.framePeriod)
	}
	return now.Sub(p.activated) >= initial
}

func (p *videoCapture) trackWriteAge(now, sessionStart time.Time) time.Duration {
	if started := p.writeStarted.Load(); started != 0 {
		return now.Sub(sessionStart.Add(time.Duration(started - 1)))
	}
	return 0
}

func (p *videoCapture) requestKeyframe() bool {
	if !p.native.Load() {
		return false
	}
	// The encoder coalesces pending requests and enforces the 250 ms
	// interval at the actual IDR. Dropping another PLI here can lose the
	// only request for a replacement if the last IDR was itself lost.
	select {
	case p.keyframes <- struct{}{}:
	default:
	}
	return true
}

const transportWriteTimeout = 5 * time.Second

func (p *videoCapture) close() {
	p.stop()
	if p.abortTransport == nil {
		<-p.done
		return
	}
	// The session watchdog also performs encoder handoffs. While it waits
	// here, only stopping ICE can release a blocked track write. Retain the
	// same deadline and never let two encoders advance the shared RTP clock.
	timer := time.NewTimer(transportWriteTimeout - p.trackWriteAge(time.Now(), p.sessionStart))
	defer timer.Stop()
	for {
		select {
		case <-p.done:
			return
		case now := <-timer.C:
			age := p.trackWriteAge(now, p.sessionStart)
			if age >= transportWriteTimeout {
				p.abortTransport(age)
				<-p.done
				return
			}
			timer.Reset(transportWriteTimeout - age)
		}
	}
}

func (p *videoCapture) finishFrame() {
	// Stop immediately between pictures. An in-flight picture must publish its
	// last fragment before the new encoder starts using the shared RTP clock.
	if p.boundary.stopAfterFrame() {
		p.close()
		return
	}
	timer := time.NewTimer(max(100*time.Millisecond, p.framePeriod))
	defer timer.Stop()
	select {
	case <-p.done:
	case <-timer.C:
		// A stalled or unusually large picture cannot block the new IDR.
		p.close()
		return
	}
	p.stop()
}

// Keep the original encoder publishing during a transient stall. A cold
// restart is needed only if neither encoder can supply a picture.
func recoverStalledCapture(ctx context.Context, current, next *videoCapture, start time.Time, timeout <-chan time.Time) *videoCapture {
	select {
	case <-ctx.Done():
		next.close()
		current.close()
		return nil
	case <-next.staged:
		if current.stalled(time.Now(), start) {
			current.finishFrame()
			next.activate()
			return next
		}
		next.close()
	case <-current.done:
		current.stop()
		next.activate()
		return next
	case <-next.done:
		next.stop()
	case <-timeout:
		next.close()
	}
	if !current.stalled(time.Now(), start) {
		return current
	}
	current.close()
	return nil
}

func sendVideo(ctx context.Context, cancel context.CancelFunc, track *webrtc.TrackLocalStaticRTP, displays *sessionDisplays, q Quality, updates chan Quality, peerReady, keyframes <-chan struct{}, online bool, codec string, playoutExtension uint8, playoutMax *atomic.Uint32, pacingFeedback *videoPacingFeedback, trace *videoDiagnostics) error {
	const stageTimeout = 1500 * time.Millisecond
	clock := new(videoClock)
	start := time.Now()
	backend := newCaptureBackend(codec)
	abortTransport := func(age time.Duration) {
		cancel()
		trace.write("transport-write-stalled", struct{ WriteMs int64 }{age.Milliseconds()})
	}
	bytesPerMegabit := int64(200000)
	if online {
		// Pace internet streams at 125% of the video target before packet overhead.
		bytesPerMegabit = 156250
	}
	begin := func(q Quality, standby, overlap bool) *videoCapture {
		target := displays.uacTarget()
		captureQuality := q
		if target.exe != "" {
			captureQuality = Quality{FPS: uacFPS, Mbps: min(q.Mbps, 8), Preset: 2}
		}
		child, stop := context.WithCancel(ctx)
		done := make(chan error, 1)
		ready := make(chan time.Time, 1)
		staged := make(chan struct{})
		gate := make(chan struct{})
		boundary := new(captureBoundary)
		capture := &videoCapture{stop: stop, done: done, ready: ready, staged: staged, gate: gate, boundary: boundary,
			abortTransport: abortTransport, sessionStart: start,
			keyframes: make(chan struct{}, 1), framePeriod: time.Second / time.Duration(captureQuality.FPS), quality: q,
			uac:            target,
			refreshStarted: make(chan struct{}, 1)}
		writer := &capturePublisher{ctx: child, out: track, clock: clock, gate: gate, staged: staged, boundary: boundary, frameTicks: uint32(90000 / captureQuality.FPS),
			framePeriod:      capture.framePeriod,
			pacer:            &videoPacer{bytesPerSecond: int64(captureQuality.Mbps) * bytesPerMegabit, avoidBursts: codec == webrtc.MimeTypeAV1},
			pacingFeedback:   pacingFeedback,
			playoutExtension: playoutExtension, playoutMax: playoutMax,
			started: start, lastFrame: &capture.lastFrame, writeStarted: &capture.writeStarted,
			trace: trace,
		}
		if !standby {
			capture.activate()
		}
		go func() {
			var err error
			if capture.uac.exe != "" {
				size := target.size
				if size.width == 0 {
					size = uacSize{uacWidth, uacHeight}
				}
				err = captureUAC(child, writer, start, displays, target, captureQuality, size, codec, ready)
			} else {
				err = backend.capture(child, writer, start, displays, q, capture, ready, overlap)
			}
			writer.pacer.close()
			done <- err
		}()
		return capture
	}
	// Warm up capture during ICE and DTLS without publishing before connection.
	current := begin(q, true, false)
	connectionTimer := time.NewTimer(20 * time.Second)
	defer connectionTimer.Stop()
	select {
	case <-ctx.Done():
		current.close()
		return ctx.Err()
	case <-connectionTimer.C:
		current.close()
		return fmt.Errorf("ICE connection timed out")
	case <-peerReady:
		connectionTimer.Stop()
		priority, restore := beginStreamingHostPriority()
		defer restore()
		if trace != nil {
			trace.priorityClass.Store(priority)
		}
		current.activate()
	}
	watchdog := time.NewTicker(250 * time.Millisecond)
	defer watchdog.Stop()
	failures := 0
captureLoop:
	for {
		if current == nil {
			current = begin(q, false, false)
		}
		var captureErr error
		displayChanged := false
		select {
		case <-ctx.Done():
			current.close()
			return ctx.Err()
		case q = <-updates:
			if current.uac.exe != "" {
				continue
			}
			if q == current.quality {
				log.Print("receiver requested video refresh")
				if current.requestKeyframe() {
					continue
				}
			} else {
				log.Printf("receiver changed video settings: %dx%d, %d FPS, %d Mbps, P%d", q.Width, q.Height, q.FPS, q.Mbps, q.Preset)
			}
		case <-keyframes:
			// Native capture can produce an IDR in-place. FFmpeg sends periodic
			// IDRs: PLI and FIR say nothing about whether capture itself stopped.
			current.requestKeyframe()
			continue
		case <-displays.changed:
			displayChanged = true
			target := displays.uacTarget()
			if current.uac != target {
				// Start preparing the other desktop immediately. Its first
				// packet waits on the gate until the old writer has stopped.
				// Two secure captures cannot own the one-shot worker together.
				if current.uac.exe != "" && target.exe != "" {
					current.finishFrame()
					current = nil
				} else {
					next := begin(q, true, true)
					current.finishFrame()
					next.activate()
					current = next
				}
				continue
			}
			if current.uac.exe != "" {
				continue
			}
		case <-watchdog.C:
			now := time.Now()
			if current.stalled(now, start) {
				if writeAge := current.trackWriteAge(now, start); writeAge >= 250*time.Millisecond {
					// A second capture would use the same blocked transport.
					// Allow transient stalls, then release ICE on session
					// cancellation so shutdown can release the writer.
					if writeAge < transportWriteTimeout {
						continue
					}
					abortTransport(writeAge)
					current.abortTransport = nil
					current.close()
					return fmt.Errorf("video transport write stalled for %v", writeAge.Round(time.Millisecond))
				}
				if current.lastFrame.Load() != 0 && current.uac.exe == "" {
					next := begin(q, true, true)
					timer := time.NewTimer(stageTimeout)
					recovered := recoverStalledCapture(ctx, current, next, start, timer.C)
					timer.Stop()
					if recovered != nil {
						trace.write("capture-stall-recovery", struct{ Replaced bool }{recovered != current})
						current = recovered
						continue
					}
				} else {
					current.close()
				}
				captureErr = fmt.Errorf("no complete video frame published before deadline")
			} else {
				continue
			}
		case captureErr = <-current.done:
			current.stop()
			if current.uac.exe != "" && errors.Is(captureErr, errUACEnded) {
				// A completed consent dialog isn't an encoder failure. The
				// display watcher may already have signalled the desktop return.
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-displays.changed:
				case <-time.After(250 * time.Millisecond):
					// The prompt can vanish without a desktop-change event.
					// Input remains suspended until a fresh normal capture.
				}
				current = nil
				failures = 0
				continue
			}
			if captureErr == nil {
				captureErr = fmt.Errorf("capture exited")
			}
		}
		if captureErr != nil {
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
			failures = min(failures+1, 4)
			trace.write("capture-retry", struct{ Attempt int }{failures})
			log.Printf("capture stopped (attempt %d): %v", failures, captureErr)
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-displays.changed:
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
		trace.write("capture-staging", q)
		timer := time.NewTimer(stageTimeout)
		for {
			select {
			case <-ctx.Done():
				timer.Stop()
				next.close()
				current.close()
				return ctx.Err()
			case <-next.staged:
				timer.Stop()
				current.finishFrame()
				next.activate()
				current = next
				continue captureLoop
			case <-current.done:
				timer.Stop()
				current.stop()
				next.activate()
				current = next
				continue captureLoop
			case <-next.refreshStarted:
				// The Windows mode change and output re-probe precede encoder startup.
				timer.Reset(stageTimeout + 2*displayCommandTimeout)
				continue
			case <-displays.changed:
				timer.Stop()
				next.close()
				if current.uac != displays.uacTarget() {
					current.finishFrame()
					current = nil
				} else {
					select {
					case displays.changed <- struct{}{}:
					default:
					}
				}
				continue captureLoop
			case <-next.done:
				timer.Stop()
				next.stop()
			case <-timer.C:
				next.close()
			}
			break
		}
		if displayChanged {
			// The old capture can still publish from the previous monitor while
			// its replacement needs the old capture resources to be released.
			current.finishFrame()
			current = nil
			continue
		}
		// Keep sending the current capture when the replacement fails to
		// produce a frame. The next request or actual capture failure can retry.
	}
}
