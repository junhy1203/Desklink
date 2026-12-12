package main

import (
	"context"
	"testing"
	"time"
)

// Use the platform timer without capturing a desktop or writing to a socket.
func BenchmarkDirectAV1GamePacing(b *testing.B) {
	const period = time.Second / 65
	const packets = 308
	const payload = videoPacketWireBytes - videoPacketOverhead
	ctx := context.Background()
	p := videoPacer{bytesPerSecond: 190 * 156250, avoidBursts: true}
	defer p.close()
	var peak, late, waits int
	for range b.N {
		start := p.clock.now()
		p.beginFrame(period, false, true, packets*videoPacketWireBytes)
		burst := 0
		for i := range packets {
			d, err := p.wait(ctx, payload, i == packets-1)
			if err != nil {
				b.Fatal(err)
			}
			if d > 0 {
				waits++
				burst = 0
			}
			burst++
			peak = max(peak, burst)
		}
		if p.clock.now().Sub(start) >= period {
			late++
		}
	}
	b.ReportMetric(float64(peak), "max-packets/burst")
	b.ReportMetric(float64(late)/float64(b.N)*100, "late-%")
	b.ReportMetric(float64(waits)/float64(b.N), "waits/frame")
}

func TestDirectAV1GamePacing(t *testing.T) {
	const fps = 65
	const period = time.Second / fps
	const rate = 190 * 156250
	const payload = videoPacketWireBytes - videoPacketOverhead
	for _, tc := range []struct {
		name       string
		packets    int
		recovering bool
	}{
		{"full", 308, false},
		{"full recovery", 308, true},
		{"spread recovery", 250, true},
		{"medium", 140, false},
		{"medium recovery", 140, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, late := range []time.Duration{0, 150 * time.Microsecond, 300 * time.Microsecond} {
				p := videoPacer{bytesPerSecond: rate, avoidBursts: true}
				const tail = 660
				wire := int64((tc.packets-1)*videoPacketWireBytes + tail + videoPacketOverhead)
				start := time.Unix(1, 0)
				now := start
				var longest time.Duration
				var burst, peak, waits int
				for frame := range fps {
					tick := start.Add(time.Duration(frame) * period)
					if now.Before(tick) {
						now, burst = tick, 0
					}
					p.beginFrame(period, !tc.recovering, tc.recovering, wire)
					for i := range tc.packets {
						last := i == tc.packets-1
						size := payload
						if last {
							size = tail
						}
						if d := p.delay(now, size, last); d > 0 {
							deadline := now.Add(d)
							now = deadline.Add(late)
							p.recordWakeup(deadline, now)
							waits++
							burst = 0
						}
						burst++
						peak = max(peak, burst)
					}
					longest = max(longest, now.Sub(tick))
					if p.remainingWire != 0 || p.bytesPerSecond != rate {
						t.Fatal("changed wire budget or failed to account for the full frame")
					}
				}
				t.Logf("late=%v max burst=%d longest=%v waits=%d", late, peak, longest, waits)
				if longest >= period || peak > 12 || (late == 0 && peak > 7) {
					t.Errorf("missed frame or exceeded burst budget at %v", late)
				}
			}
		})
	}
}

func TestDirectAV1CoarseTimer(t *testing.T) {
	const packets = 310
	const period = time.Second / 65
	const late = 800 * time.Microsecond
	for _, mbps := range []int64{190, 500} {
		for _, recovering := range []bool{false, true} {
			p := videoPacer{bytesPerSecond: mbps * 156250, avoidBursts: true}
			p.beginFrame(period, !recovering, recovering, packets*videoPacketWireBytes)
			start := time.Unix(1, 0)
			now := start
			burst, peak := 0, 0
			for i := range packets {
				if d := p.delay(now, 1188, i == packets-1); d > 0 {
					deadline := now.Add(d)
					now = deadline.Add(late)
					p.recordWakeup(deadline, now)
					burst = 0
				}
				burst++
				peak = max(peak, burst)
			}
			t.Logf("%d Mbps recovery=%v peak=%d elapsed=%v", mbps, recovering, peak, now.Sub(start))
			// A 0.8ms oversleep on every batch is too long for 65 FPS.
			// Keep the recovery cap, without forcing it on a healthy link.
			if peak > 16 || (recovering && peak > 12) || (!recovering && now.Sub(start) > 18*time.Millisecond) {
				t.Error("excessive catch-up burst or accumulated timer delays")
			}
		}
	}
}
