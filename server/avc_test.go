package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

type packetCapture struct{ packets []*rtp.Packet }

type testPacketWriter func(*rtp.Packet) error

func (w testPacketWriter) WriteRTP(packet *rtp.Packet) error { return w(packet) }

func (c *packetCapture) WriteRTP(p *rtp.Packet) error {
	c.packets = append(c.packets, p.Clone())
	return nil
}

func TestPacerBatchesFragmentTimersWithinByteBudget(t *testing.T) {
	const payload = 1188
	start := time.Now()
	p := videoPacer{bytesPerSecond: 12_500_000} // 100 Mbps including overhead
	now := start
	spacing := time.Duration(int64(payload+80) * int64(time.Second) / p.bytesPerSecond)
	waits := 0
	for i := 1; i <= 1000; i++ {
		if delay := p.delay(now, payload, i%100 == 0); delay > 0 {
			now = now.Add(delay)
			waits++
		}
		earliest := start.Add(time.Duration(i)*spacing - 2*time.Millisecond)
		if now.Before(earliest) || now.Sub(earliest) > 2*time.Millisecond {
			t.Fatalf("packet %d escaped the pacing window by %v", i, now.Sub(earliest))
		}
	}
	if waits > 200 {
		t.Fatalf("needed %d timer wakeups for 1000 packets", waits)
	}
	t.Logf("1000 fragments, %d scheduled waits", waits)
	// No idle credit is carried into a new frame. Markers and low-rate
	// streams do not request an additional batching delay.
	idle := now.Add(time.Second)
	if delay := p.delay(idle, payload, false); delay > 0 || !p.next.Equal(idle.Add(spacing)) {
		t.Fatal("unexpected pacing budget after idle")
	}
	p.next = idle.Add(3 * time.Millisecond)
	if got := p.delay(idle, payload, true); got != time.Millisecond+spacing {
		t.Fatalf("marker received an extra batching delay: %v", got)
	}
	p = videoPacer{bytesPerSecond: 125_000}
	if got := p.delay(idle, payload, false); got != time.Duration(payload+80)*time.Second/125_000-2*time.Millisecond {
		t.Fatalf("low-rate packet received an extra batching delay: %v", got)
	}
}

func TestHealthyPacingLimitsBurstsAndRepaysCredit(t *testing.T) {
	const payload = 1188
	const rate = 1_875_000 // 125% of a 12 Mbps stream
	const period = time.Second / 60
	start := time.Now()
	p := videoPacer{bytesPerSecond: rate}
	p.beginFrame(period, true, false, 0)
	now := start
	spacing := time.Duration(payload+80) * time.Second / rate
	for i := 1; i <= 1000; i++ {
		if delay := p.delay(now, payload, i%20 == 0); delay > 0 {
			now = now.Add(delay)
		}
		elapsed := now.Sub(start)
		if elapsed < time.Duration(i)*(spacing/4)-500*time.Microsecond ||
			elapsed < time.Duration(i)*spacing-2*time.Millisecond-p.frameCredit {
			t.Fatalf("packet %d exceeded short or sustained budget", i)
		}
		if i == 20 && elapsed >= time.Duration(i)*spacing/2 {
			t.Fatalf("first nominal picture took %v", elapsed)
		}
	}
	retained := p.next
	p.beginFrame(period, false, true, 0)
	if p.next != retained || p.frameCredit != 0 {
		t.Fatal("loss must withdraw the burst allowance without erasing outstanding debt")
	}
	p = videoPacer{bytesPerSecond: 100_000_000}
	p.beginFrame(period, true, false, 0)
	if p.frameCredit > 24*1024*time.Second/100_000_000 {
		t.Fatal("high-rate burst exceeded 24 KiB of extra credit")
	}
}

func TestPacerBoundsLossBurstsAtHighRates(t *testing.T) {
	const payload = 1188
	for _, rate := range []int64{25_000_000, 78_125_000} {
		start := time.Now()
		now := start
		p := videoPacer{bytesPerSecond: rate}
		p.beginFrame(time.Second/85, true, true, 0)
		const packets = 1000
		burst, maxBurst := 0, 0
		for i := 1; i <= packets; i++ {
			if delay := p.delay(now, payload, i == packets); delay > 0 {
				now = now.Add(delay)
				burst = 0
			}
			burst++
			maxBurst = max(maxBurst, burst)
		}
		if maxBurst > 16 {
			t.Fatalf("%d bytes/sec sent %d datagrams in one burst", rate, maxBurst)
		}
		nominal := packets * time.Duration(int64(payload+videoPacketOverhead)*int64(time.Second)/rate)
		if elapsed := now.Sub(start); elapsed < nominal-2*time.Millisecond || elapsed > nominal+2*time.Millisecond {
			t.Fatalf("%d bytes/sec took %v for %v of media", rate, elapsed, nominal)
		}
	}
}

func TestAV1FullRateRecoveryBurst(t *testing.T) {
	const packets, rate = 310, 190 * 156250
	const period = time.Second / 65
	for _, relay := range []bool{false, true} {
		p := videoPacer{bytesPerSecond: rate, avoidBursts: true, relayed: relay}
		p.beginFrame(period, false, true, packets*videoPacketWireBytes)
		if p.frameRate != 0 {
			t.Fatal("fixture must exercise the full wire rate")
		}
		limit := directRecoveryBytes
		if relay {
			limit = recoveryBurstBytes
		}
		start := time.Unix(1, 0)
		now := start
		burst, waits := 0, 0
		for i := range packets {
			if delay := p.delay(now, 1188, i == packets-1); delay > 0 {
				now = now.Add(delay)
				if waits == 0 {
					now = now.Add(800 * time.Microsecond)
				}
				waits++
				burst = 0
			}
			burst++
			if burst*videoPacketWireBytes > limit {
				t.Fatalf("relay=%v burst=%d at packet %d", relay, burst, i)
			}
		}
		elapsed := now.Sub(start)
		if elapsed < time.Duration(packets*videoPacketWireBytes-limit)*time.Second/rate || elapsed >= period {
			t.Fatalf("relay=%v full picture took %v", relay, elapsed)
		}
	}
}

func TestNativeKeyframeRetrySurvivesLostIDR(t *testing.T) {
	p := videoCapture{keyframes: make(chan struct{}, 1)}
	if p.requestKeyframe() {
		t.Fatal("FFmpeg cannot accept a native refresh")
	}
	p.native.Store(true)
	for range 2 {
		if !p.requestKeyframe() || !p.requestKeyframe() || len(p.keyframes) != 1 {
			t.Fatal("a new request must reach the encoder, coalescing pending duplicates")
		}
		<-p.keyframes
	}
}

func TestPacerShortTailKeepsWireDeadlineWithoutWaitingForFullBatch(t *testing.T) {
	const payload = videoPacketWireBytes - videoPacketOverhead
	const tail = 120
	start := time.Unix(100, 0)
	for _, relay := range []bool{false, true} {
		p := videoPacer{bytesPerSecond: 25_000_000, avoidBursts: true, relayed: relay}
		p.beginFrame(time.Second/75, true, false, 20*videoPacketWireBytes+tail+videoPacketOverhead)
		// Isolate the last two packets with a small outstanding pacing debt.
		p.remainingWire = videoPacketWireBytes + tail + videoPacketOverhead
		p.next = start.Add(2 * time.Millisecond)
		reference := p
		base := reference.delay(start, payload, true)
		wait := p.delay(start, payload, false)
		tailTime := time.Duration((tail + videoPacketOverhead) * int64(time.Second) / p.frameRate)
		if base <= 0 || wait < base+tailTime || wait > base+tailTime+time.Nanosecond {
			t.Fatalf("relay=%v wait=%v, wire deadline=%v + tail=%v", relay, wait, base, tailTime)
		}
		if wait := p.delay(start.Add(wait), tail, true); wait > 0 || p.remainingWire != 0 {
			t.Fatalf("relay=%v extra marker wait=%v, remaining=%d", relay, wait, p.remainingWire)
		}
	}
}

func TestPacerSpreadsSmallAV1FramesDuringLoss(t *testing.T) {
	const videoPayload = 1188
	const packets = 40
	const frameWireBytes = packets * (videoPayload + videoPacketOverhead)
	p := videoPacer{bytesPerSecond: 25_000_000}
	period := time.Second / 70
	start := time.Now()
	p.beginFrame(period, false, true, frameWireBytes)
	if p.frameRate <= 0 || p.frameRate >= p.bytesPerSecond {
		t.Fatalf("small frame rate was not spread: %d", p.frameRate)
	}
	now := start
	consecutive := 0
	for i := range packets {
		if wait := p.delay(now, videoPayload, i == packets-1); wait > 0 {
			now = now.Add(wait)
			consecutive = 0
		}
		consecutive++
		if consecutive > 4 {
			t.Fatalf("packet %d formed a %d-packet burst", i, consecutive)
		}
	}
	if elapsed := now.Sub(start); elapsed < 5*time.Millisecond || elapsed > period/2 {
		t.Fatalf("small frame took %v, frame period %v", elapsed, period)
	}
	p.beginFrame(period, false, true, 400_000)
	if p.frameRate != 0 {
		t.Fatal("large frame lost its original wire rate")
	}
	p.beginFrame(period, true, false, frameWireBytes)
	if p.frameRate != 0 || p.frameCredit <= 0 {
		t.Fatal("loss-free frame was paced as a recovery frame")
	}
}

func TestAV1PacerPreventsBurstsBeforeLossReport(t *testing.T) {
	const payload, packets = 1188, 30
	wireBytes := int64(packets * (payload + videoPacketOverhead))
	period := time.Second / 70
	p := videoPacer{bytesPerSecond: 18_750_000, avoidBursts: true}
	for _, healthy := range []bool{false, true} {
		p.beginFrame(period, healthy, false, wireBytes)
		if p.frameRate == 0 || p.frameCredit != 0 {
			t.Fatalf("healthy=%t: frame does not spread before loss: %+v", healthy, p)
		}
		start := time.Now()
		now := start
		for i := range packets {
			if delay := p.delay(now, payload, i == packets-1); delay > 0 {
				now = now.Add(delay)
			}
		}
		if elapsed := now.Sub(start); elapsed < 3*time.Millisecond || elapsed > period/3 {
			t.Fatalf("healthy=%t: %v to send a frame", healthy, elapsed)
		}
		p.next = time.Time{}
	}
	p.beginFrame(period, true, false, 400000)
	if p.frameRate != 0 || p.frameCredit != 0 {
		t.Fatal("large frame should keep its normal rate without accumulated burst credit")
	}
}

func TestAV1PacerSpreadsLargePicturesWithinTheFrameDeadline(t *testing.T) {
	const packets = 384
	const period = time.Second / 75
	const rate = 62_500_000 // Existing wire rate at a 400 Mbps online setting.
	const wireBytes = packets * videoPacketWireBytes
	start := time.Unix(0, 0)
	for _, recovering := range []bool{false, true} {
		p := videoPacer{bytesPerSecond: rate, avoidBursts: true}
		p.beginFrame(period, !recovering, recovering, wireBytes)
		if p.frameRate >= rate || p.frameRate < wireBytes*int64(time.Second)/int64(period) {
			t.Fatalf("recovering=%v: unexpected picture wire rate %d", recovering, p.frameRate)
		}
		now := start
		for i := range packets {
			if delay := p.delay(now, videoPacketWireBytes-videoPacketOverhead, i == packets-1); delay > 0 {
				now = now.Add(delay)
			}
		}
		elapsed := now.Sub(start)
		if elapsed <= wireBytes*time.Second/rate || elapsed >= period {
			t.Fatalf("recovering=%v: %v between first packet and marker, period %v", recovering, elapsed, period)
		}
	}
}

func TestRelayPacerSpreadsLargeAV1TransitionFrames(t *testing.T) {
	const rate = 34_375_000 // 125% of a 220 Mbps stream.
	const frameBytes = 150 * (1188 + videoPacketOverhead)
	const period = time.Second / 80
	p := videoPacer{bytesPerSecond: rate, avoidBursts: true}
	p.beginFrame(period, true, false, frameBytes)
	if p.frameRate != 0 {
		t.Fatal("the direct stream should retain its wire rate for this frame")
	}
	p.relayed = true
	p.beginFrame(period, true, false, frameBytes)
	if want := int64(frameBytes * time.Second / (period / 2)); p.frameRate != want {
		t.Fatalf("relay transition rate = %d, want %d", p.frameRate, want)
	}
	p.beginFrame(period, false, true, frameBytes)
	if want := int64(frameBytes * time.Second / (period/2 + 3*time.Millisecond)); p.frameRate != want {
		t.Fatalf("relay recovery rate = %d, want %d", p.frameRate, want)
	}
	p.beginFrame(period, false, true, 400_000)
	if p.frameRate != 0 {
		t.Fatal("a frame larger than the spread window should keep the sustained wire rate")
	}
}

func TestSpreadPacerKeepsFrameCadenceWithCoarseTimerWakeups(t *testing.T) {
	const payload = videoPacketWireBytes - videoPacketOverhead
	const period = time.Second / 75
	const wakeup = 800 * time.Microsecond
	for _, tc := range []struct {
		name       string
		packets    int
		relayed    bool
		recovering bool
		burstBytes int
	}{
		{"relay", 168, true, false, recoveryBurstBytes},
		{"relay recovering", 206, true, true, recoveryBurstBytes},
		{"direct", 100, false, false, recoveryBurstBytes},
		{"direct recovering", 168, false, true, directRecoveryBytes},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := videoPacer{bytesPerSecond: 34_375_000, avoidBursts: true, relayed: tc.relayed}
			p.beginFrame(period, !tc.recovering, tc.recovering, int64(tc.packets*videoPacketWireBytes))
			if p.frameRate == 0 {
				t.Fatal("expected spread pacing on the frame")
			}
			start := time.Unix(0, 0)
			now := start
			waits, burst := 0, 0
			for i := range tc.packets {
				if wait := p.delay(now, payload, i == tc.packets-1); wait > 0 {
					// Round the timer up to model delayed wakeups under contention.
					deadline := now.Add(wait)
					now = now.Add(((wait + wakeup - 1) / wakeup) * wakeup)
					p.recordWakeup(deadline, now)
					waits++
					burst = 0
				}
				burst++
				if burst*videoPacketWireBytes > tc.burstBytes {
					t.Fatalf("packet %d exceeded the recovery burst budget", i)
				}
			}
			if elapsed := now.Sub(start); elapsed > period || waits > 16 {
				t.Fatalf("%d packets took %v across %d timer waits, frame period %v", tc.packets, elapsed, waits, period)
			}
		})
	}
}

func TestDirectSpreadPacerReturnsToSmallerBatchesWhenWakeupsRecover(t *testing.T) {
	const payload = videoPacketWireBytes - videoPacketOverhead
	start := time.Unix(0, 0)
	p := videoPacer{bytesPerSecond: 34_375_000, avoidBursts: true}
	p.beginFrame(time.Second/75, true, false, 100*videoPacketWireBytes)
	firstWait := func(now time.Time) int {
		for i := 0; i < 16; i++ {
			if p.delay(now, payload, false) > 0 {
				return i
			}
		}
		return 16
	}
	if got := firstWait(start); got != 4 {
		t.Fatalf("normal direct burst: %d packets, want 4", got)
	}
	woke := start.Add(pacerLateWake)
	p.recordWakeup(start, woke)
	if got := firstWait(woke); got <= 4 {
		t.Fatalf("timer overshoot did not increase the batch: %d packets", got)
	}
	if got := firstWait(woke.Add(pacerBatchHold)); got != 4 {
		t.Fatalf("direct burst after cooldown: %d packets, want 4", got)
	}
}

func TestSpreadPacerDoesNotAccumulateLateWakeupsOnSmallPictures(t *testing.T) {
	const period = time.Second / 60
	const packets = 72
	const overshoot = 800 * time.Microsecond
	for _, relay := range []bool{false, true} {
		p := videoPacer{bytesPerSecond: 32_000_000, avoidBursts: true, relayed: relay}
		p.beginFrame(period, false, true, packets*videoPacketWireBytes)
		start := time.Unix(1, 0)
		now := start
		burst := 0
		for i := range packets {
			if wait := p.delay(now, 1188, i == packets-1); wait > 0 {
				deadline := now.Add(wait)
				now = deadline.Add(overshoot)
				p.recordWakeup(deadline, now)
				burst = 0
			}
			burst++
			if burst > 16 || (!relay && burst > 12) {
				t.Fatalf("relay=%v: burst of %d packets", relay, burst)
			}
		}
		window := time.Duration(packets * videoPacketWireBytes * int64(time.Second) / p.frameRate)
		if elapsed := now.Sub(start); elapsed > window+2*overshoot || elapsed < window-2*time.Millisecond {
			t.Fatalf("relay=%v: elapsed %v for %v window", relay, elapsed, window)
		}
	}
}

func TestAV1SpeedPresetUsesOneFrameOfEncoderBuffer(t *testing.T) {
	output := display{width: 1920, height: 1080}
	for i, want := range []string{"1000k", "2000k", "2000k"} {
		preset := i + 1
		args := (Quality{FPS: 80, Mbps: 80, Preset: preset}).encoderArgs(output, webrtc.MimeTypeAV1)
		index := slices.Index(args, "-bufsize")
		if index < 0 || index+1 == len(args) || args[index+1] != want {
			t.Fatalf("AV1 P%d arguments should contain -bufsize %s: %v", preset, want, args)
		}
	}
}

func TestPacingFeedbackBacksOffOnLossAndExpires(t *testing.T) {
	f := new(videoPacingFeedback)
	start := time.Now()
	f.observe(start, false)
	if f.healthyUntil.Load() != start.Add(3*time.Second).UnixMilli() {
		t.Fatal("clean receiver report must enable a bounded burst interval")
	}
	f.observe(start, true)
	if f.lossUntil.Load() != start.Add(5*time.Second).UnixMilli() {
		t.Fatal("loss must bound packet bursts during recovery")
	}
	f.observe(start.Add(4*time.Second), false)
	if f.healthyUntil.Load() != 0 {
		t.Fatal("a clean report immediately after loss must not enable bursts")
	}
	f.observe(start.Add(5*time.Second), false)
	if f.healthyUntil.Load() != start.Add(8*time.Second).UnixMilli() {
		t.Fatal("clean reports should restore acceleration after the cooldown")
	}
}

func TestInitialPlayoutLimitFromOffer(t *testing.T) {
	for _, tc := range []struct {
		quality string
		want    uint32
	}{
		{`{"fps":75,"mbps":200}`, 6},
		{`{"fps":75,"mbps":200,"playoutDelayMs":0}`, 0},
		{`{"fps":75,"mbps":200,"playoutDelayMs":120}`, 12},
		{`{"fps":75,"mbps":200,"playoutDelayMs":999}`, 6},
	} {
		var q initialVideoQuality
		if err := json.Unmarshal([]byte(tc.quality), &q); err != nil {
			t.Fatal(err)
		}
		var limit atomic.Uint32
		limit.Store(6)
		setPlayoutLimit(&limit, q.PlayoutDelayMs)
		if limit.Load() != tc.want || q.FPS != 75 || q.Mbps != 200 {
			t.Fatalf("unexpected offer preferences for %s", tc.quality)
		}
	}
}

func TestHighLossWithdrawsParityUntilPathRecovers(t *testing.T) {
	f := new(videoPacingFeedback)
	now := time.Now()
	f.receiverReport(now, 2)
	if f.repairUntil.Load() <= now.UnixMilli() {
		t.Fatal("moderate loss should enable parity")
	}
	f.receiverReport(now, 12)
	f.observe(now, true) // another NACK while the path is overloaded
	f.receiverReport(now, 6)
	if f.repairUntil.Load() != 0 || f.healthyUntil.Load() != 0 {
		t.Fatal("backoff must suppress both parity and bursts")
	}
	f.receiverReport(now, 3)
	if f.repairUntil.Load() <= now.UnixMilli() {
		t.Fatal("parity should resume after an improved receiver report")
	}
}

func TestVideoCaptureWatchdogTracksCompleteFrames(t *testing.T) {
	start := time.Now()
	capture := videoCapture{gate: make(chan struct{}), framePeriod: time.Second / 60}
	capture.activate()
	if capture.stalled(start.Add(time.Second), start) || !capture.stalled(start.Add(6*time.Second), start) {
		t.Fatal("the startup deadline should be longer than the steady-state deadline")
	}
	sink := new(packetCapture)
	publisher := &capturePublisher{ctx: context.Background(), out: sink, clock: new(videoClock), gate: capture.gate,
		staged: make(chan struct{}), started: start, lastFrame: &capture.lastFrame}
	packet := &rtp.Packet{Header: rtp.Header{Timestamp: 1000}}
	if err := publisher.WriteRTP(packet); err != nil {
		t.Fatal(err)
	}
	if capture.lastFrame.Load() != 0 {
		t.Fatal("a partial picture is not progress")
	}
	packet.Marker = true
	if err := publisher.WriteRTP(packet); err != nil {
		t.Fatal(err)
	}
	progress := capture.lastFrame.Load()
	published := start.Add(time.Duration(progress - 1))
	if progress == 0 || capture.stalled(published.Add(749*time.Millisecond), start) ||
		!capture.stalled(published.Add(750*time.Millisecond), start) {
		t.Fatal("the watchdog should measure from the last complete picture")
	}
	capture.framePeriod = time.Second
	if capture.stalled(published.Add(2*time.Second), start) {
		t.Fatal("low configured frame rates need a longer deadline")
	}
}

func TestVideoCaptureDistinguishesBlockedTransportFromEncoder(t *testing.T) {
	start := time.Now()
	capture := videoCapture{gate: make(chan struct{}), framePeriod: time.Second / 70}
	capture.activate()
	publisher := &capturePublisher{ctx: t.Context(), clock: new(videoClock),
		gate: capture.gate, staged: make(chan struct{}), started: start,
		lastFrame: &capture.lastFrame, writeStarted: &capture.writeStarted,
		out: testPacketWriter(func(*rtp.Packet) error {
			if capture.trackWriteAge(time.Now().Add(time.Second), start) < time.Second {
				t.Error("missing active transport write")
			}
			if capture.lastFrame.Load() != 0 {
				t.Error("blocked write was recorded as a complete frame")
			}
			return io.ErrClosedPipe
		})}
	if err := publisher.WriteRTP(&rtp.Packet{Header: rtp.Header{Marker: true}}); err != io.ErrClosedPipe {
		t.Fatalf("got %v, want transport error", err)
	}
	if capture.trackWriteAge(time.Now(), start) != 0 || capture.lastFrame.Load() != 0 {
		t.Fatal("terminated write was left active or recorded as a complete frame")
	}
}

func TestRecoverStalledCaptureWaitsForStagedReplacement(t *testing.T) {
	for _, recovers := range []bool{false, true} {
		name := "switch to staged encoder"
		if recovers {
			name = "keep original encoder after recovery"
		}
		t.Run(name, func(t *testing.T) {
			start := time.Now().Add(-2 * time.Second)
			newCapture := func() (*videoCapture, chan struct{}, <-chan struct{}) {
				staged := make(chan struct{})
				done := make(chan error, 1)
				stopped := make(chan struct{})
				capture := &videoCapture{staged: staged, done: done, gate: make(chan struct{}),
					boundary: new(captureBoundary), framePeriod: time.Second / 90}
				capture.stop = func() {
					close(stopped)
					done <- context.Canceled
				}
				return capture, staged, stopped
			}
			current, _, currentStopped := newCapture()
			next, staged, nextStopped := newCapture()
			current.activate()
			current.lastFrame.Store(1)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			result := make(chan *videoCapture, 1)
			go func() { result <- recoverStalledCapture(ctx, current, next, start, nil) }()

			select {
			case <-currentStopped:
				t.Fatal("the stalled encoder was stopped before a replacement could publish")
			case <-next.gate:
				t.Fatal("the replacement published a frame before staging")
			case <-time.After(30 * time.Millisecond):
			}
			if recovers {
				current.lastFrame.Store(time.Since(start).Nanoseconds() + 1)
			}
			close(staged)
			select {
			case got := <-result:
				want := next
				if recovers {
					want = current
				}
				if got != want {
					t.Fatal("watchdog kept the wrong encoder")
				}
			case <-time.After(time.Second):
				t.Fatal("watchdog did not handle a staged replacement")
			}

			isClosed := func(signal <-chan struct{}) bool {
				select {
				case <-signal:
					return true
				default:
					return false
				}
			}
			if isClosed(currentStopped) == recovers || isClosed(nextStopped) != recovers || isClosed(next.gate) == recovers {
				t.Fatal("only the selected encoder must remain live and activated")
			}
		})
	}
}

func TestFrameHandoffCancelsStuckPicture(t *testing.T) {
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	done := make(chan error, 1)
	boundary := new(captureBoundary)
	boundary.begin()
	go func() {
		<-ctx.Done()
		done <- ctx.Err()
	}()
	capture := videoCapture{stop: stop, done: done, boundary: boundary}
	capture.finishFrame()
	if ctx.Err() == nil {
		t.Fatal("an incomplete picture blocked the handoff")
	}
}

func TestHandoffReleasesBlockedTransport(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	child, stop := context.WithCancel(ctx)
	defer stop()
	done := make(chan error, 1)
	capture := videoCapture{stop: stop, done: done, boundary: new(captureBoundary),
		sessionStart: time.Now().Add(-transportWriteTimeout), abortTransport: func(age time.Duration) {
			if age < transportWriteTimeout || child.Err() == nil {
				t.Error("aborted before the blocked capture's deadline")
			}
			cancel()
		}}
	capture.boundary.begin()
	capture.writeStarted.Store(1)
	go func() {
		<-ctx.Done() // The track is released by session ICE teardown, not child cancellation.
		done <- ctx.Err()
	}()
	finished := make(chan struct{})
	go func() {
		capture.finishFrame()
		close(finished)
	}()
	select {
	case <-finished:
		if ctx.Err() == nil {
			t.Fatal("handoff returned with the old writer still active")
		}
	case <-time.After(time.Second):
		t.Fatal("handoff blocked the transport watchdog")
	}
}

func TestNativeAccessUnits(t *testing.T) {
	var input bytes.Buffer
	input.WriteString("DLV1")
	writeFrame := func(data []byte, micros uint64) {
		var header [12]byte
		binary.LittleEndian.PutUint32(header[:4], uint32(len(data)))
		binary.LittleEndian.PutUint64(header[4:], micros)
		input.Write(header[:])
		input.Write(data)
	}
	writeFrame([]byte{0, 0, 0, 1, 0x67, 0x42, 0, 0, 1, 0x68, 0xfe, 0, 0, 0, 1, 0x65, 0xff}, 101)
	second := append([]byte{0, 0, 1, 0x41}, bytes.Repeat([]byte{0xff}, 1400)...)
	writeFrame(second, 33434)
	sink := new(packetCapture)
	var sequence uint16
	var publishing, ready int
	err := forwardNativeVideo(&input, "video/H264", sink, &sequence, time.Now(), func() { publishing++ }, func() { ready++ })
	if !errors.Is(err, io.EOF) || publishing != 1 || ready != 1 || len(sink.packets) != 5 {
		t.Fatalf("native access units: %v, callbacks %d/%d, %d packets", err, publishing, ready, len(sink.packets))
	}
	for i, packet := range sink.packets {
		if packet.SequenceNumber != uint16(i+1) || packet.Marker != (i == 2 || i == 4) {
			t.Fatalf("fragment %d has sequence %d and marker %t", i, packet.SequenceNumber, packet.Marker)
		}
	}
	if got := sink.packets[3].Timestamp - sink.packets[2].Timestamp; got != 3000 {
		t.Fatalf("33,333 µs in RTP ticks: %d", got)
	}
}

func TestStandbyPublisherKeepsRTPClockContinuous(t *testing.T) {
	sink := new(packetCapture)
	clock := new(videoClock)
	activeGate := make(chan struct{})
	close(activeGate)
	active := &capturePublisher{ctx: context.Background(), out: sink, clock: clock, gate: activeGate, staged: make(chan struct{})}
	if err := active.WriteRTP(&rtp.Packet{Header: rtp.Header{Timestamp: 4000}}); err != nil {
		t.Fatal(err)
	}
	gate := make(chan struct{})
	staged := make(chan struct{})
	var playoutMax atomic.Uint32
	playoutMax.Store(6)
	next := &capturePublisher{ctx: context.Background(), out: sink, clock: clock, gate: gate, staged: staged, frameTicks: 1500, playoutExtension: 6, playoutMax: &playoutMax}
	done := make(chan error, 1)
	source := &rtp.Packet{Header: rtp.Header{Timestamp: 3800}}
	go func() {
		if err := next.WriteRTP(source); err != nil {
			done <- err
			return
		}
		done <- next.WriteRTP(source)
	}()
	<-staged
	if err := active.WriteRTP(&rtp.Packet{Header: rtp.Header{Timestamp: 4100}}); err != nil {
		t.Fatal(err)
	}
	close(gate)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if sink.packets[0].Extension {
		t.Fatal("an unnegotiated stream must not send the playout delay extension")
	}
	for i, packet := range sink.packets[2:] {
		if packet.Timestamp != 5600 || packet.SequenceNumber != uint16(3+i) {
			t.Fatalf("handoff fragment %d timestamp %d, sequence %d", i, packet.Timestamp, packet.SequenceNumber)
		}
		var delay rtp.PlayoutDelayExtension
		if err := delay.Unmarshal(packet.GetExtension(6)); err != nil || delay.MinDelay != 0 || delay.MaxDelay != 6 {
			t.Fatalf("fragment %d playout delay: %+v (%v)", i, delay, err)
		}
	}
}

func TestPublisherCompletesFrameBeforeSwitchingEncoders(t *testing.T) {
	gate := make(chan struct{})
	close(gate)
	sink := new(packetCapture)
	boundary := new(captureBoundary)
	p := &capturePublisher{ctx: context.Background(), out: sink, clock: new(videoClock), gate: gate, staged: make(chan struct{}), boundary: boundary}
	if err := p.WriteRTP(&rtp.Packet{Header: rtp.Header{Timestamp: 1000}}); err != nil {
		t.Fatal(err)
	}
	if boundary.stopAfterFrame() {
		t.Fatal("standby must not interrupt a partially sent picture")
	}
	if err := p.WriteRTP(&rtp.Packet{Header: rtp.Header{Timestamp: 1000, Marker: true}}); !errors.Is(err, context.Canceled) {
		t.Fatalf("old capture should stop after the last fragment: %v", err)
	}
	if err := p.WriteRTP(&rtp.Packet{Header: rtp.Header{Timestamp: 2500}}); !errors.Is(err, context.Canceled) {
		t.Fatalf("old capture should not start a new frame: %v", err)
	}
	if len(sink.packets) != 2 || sink.packets[1].SequenceNumber != 2 || !sink.packets[1].Marker {
		t.Fatal("old capture must deliver the final RTP fragment before releasing the clock")
	}
	if !new(captureBoundary).stopAfterFrame() {
		t.Fatal("an idle capture should stop without waiting for another frame")
	}
}

func TestLargeAVCAccessUnit(t *testing.T) {
	sps := []byte{0x67, 0x42, 0, 0x33}
	pps := []byte{0x68, 0xff}
	config, err := avcParameters([]byte{1, 0x42, 0, 0x33, 0xff, 0xe1, 0, 4, 0x67, 0x42, 0, 0x33, 1, 0, 2, 0x68, 0xff})
	if err != nil {
		t.Fatal(err)
	}
	nal := append([]byte{0x65}, bytes.Repeat([]byte{0xa5}, 700000)...)
	frame := binary.BigEndian.AppendUint32(nil, uint32(len(nal)))
	frame = append(frame, nal...)
	seq := uint16(65533)
	capture := new(packetCapture)
	if err = sendNALs(config, 123456, &seq, capture, false); err != nil {
		t.Fatal(err)
	}
	if err = sendNALs(frame, 123456, &seq, capture, true); err != nil {
		t.Fatal(err)
	}
	packets := capture.packets
	if len(packets) < 4 || !bytes.Equal(packets[0].Payload, sps) || !bytes.Equal(packets[1].Payload, pps) {
		t.Fatal("lost parameter sets")
	}
	var recovered []byte
	for i, p := range packets {
		if p.SequenceNumber != uint16(65534+i) || p.Timestamp != 123456 || p.Marker != (i == len(packets)-1) {
			t.Fatalf("RTP header %d", i)
		}
		if i < 2 {
			continue
		}
		if len(p.Payload) > 1188 || p.Payload[0]&31 != 28 || (p.Payload[1]&0x80 != 0) != (i == 2) || (p.Payload[1]&0x40 != 0) != p.Marker {
			t.Fatalf("FU-A header %d", i)
		}
		if i == 2 {
			recovered = append(recovered, p.Payload[0]&0xe0|p.Payload[1]&31)
		}
		recovered = append(recovered, p.Payload[2:]...)
	}
	if !bytes.Equal(nal, recovered) {
		t.Fatal("fragment data corrupted")
	}
}
