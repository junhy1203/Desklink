package main

import (
	"context"
	"testing"
	"time"
)

func TestCFRPictureDeadlinesSpaceRepeatedFrames(t *testing.T) {
	start := time.Unix(0, 0)
	const period = time.Second / 75
	p := new(videoPacer)
	if got := p.pictureDeadline(start, period); got != start {
		t.Fatalf("first picture delayed until %v", got)
	}
	if got := p.pictureDeadline(start, period); got != start.Add(period) {
		t.Fatalf("repeated picture due at %v, want a full period after the first", got)
	}
	late := start.Add(4 * period)
	if got := p.pictureDeadline(late, period); got != late {
		t.Fatalf("late picture scheduled at %v, want %v", got, late)
	}
	if got := p.pictureDeadline(late, period); got != late.Add(period) {
		t.Fatalf("late picture caused a catch-up burst at %v", got)
	}
}

func TestVideoWaitableTimerDeadlineAndCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	timer := newVideoWaitableTimer(ctx)
	if timer == nil {
		t.Skip("Windows high-resolution timer is unavailable")
	}
	defer timer.close()
	for range 3 {
		deadline := time.Now().Add(300 * time.Microsecond)
		if !timer.waitUntil(deadline, time.Now) || time.Now().Before(deadline) {
			t.Fatal("timer did not wait until its deadline")
		}
	}
	started := time.Now()
	stop := time.AfterFunc(10*time.Millisecond, cancel)
	defer stop.Stop()
	if !timer.waitUntil(started.Add(2*time.Second), time.Now) || ctx.Err() != context.Canceled || time.Since(started) >= time.Second {
		t.Fatal("cancellation did not interrupt the timer")
	}
}
