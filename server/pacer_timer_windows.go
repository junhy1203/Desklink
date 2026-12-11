package main

import (
	"context"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	pacerKernel        = windows.NewLazySystemDLL("kernel32.dll")
	pacerCreateTimer   = pacerKernel.NewProc("CreateWaitableTimerExW")
	pacerSetTimer      = pacerKernel.NewProc("SetWaitableTimer")
	pacerReadCounter   = pacerKernel.NewProc("QueryPerformanceCounter")
	pacerReadFrequency = pacerKernel.NewProc("QueryPerformanceFrequency")
)

var pacerCounterFrequency = sync.OnceValue(func() int64 {
	var frequency int64
	if pacerReadFrequency.Find() == nil && pacerReadCounter.Find() == nil {
		if ok, _, _ := pacerReadFrequency.Call(uintptr(unsafe.Pointer(&frequency))); ok != 0 {
			return frequency
		}
	}
	return 0
})

type videoPacerClock struct {
	base      time.Time
	counter   int64
	frequency int64
}

func (c *videoPacerClock) now() time.Time {
	if c.base.IsZero() {
		c.base = time.Now()
		c.frequency = pacerCounterFrequency()
		if c.frequency > 0 {
			_, _, _ = pacerReadCounter.Call(uintptr(unsafe.Pointer(&c.counter)))
		}
		return c.base
	}
	if c.frequency == 0 {
		return time.Now()
	}
	// Go reads Windows interrupt time, which can advance in increments much
	// larger than a datagram's pacing slot. Use QPC for the time between sends.
	var counter int64
	_, _, _ = pacerReadCounter.Call(uintptr(unsafe.Pointer(&counter)))
	ticks := counter - c.counter
	return c.base.Add(time.Duration(ticks/c.frequency)*time.Second +
		time.Duration(ticks%c.frequency)*time.Second/time.Duration(c.frequency))
}

type videoWaitableTimer struct {
	handles [2]windows.Handle // Cancellation event first, then the deadline timer.
	stop    func() bool
	done    chan struct{}
}

func newVideoWaitableTimer(ctx context.Context) *videoWaitableTimer {
	const highResolution = 0x00000002 // Windows 10 1803 and later.
	const timerModifyState = 0x0002
	if pacerCreateTimer.Find() != nil || pacerSetTimer.Find() != nil {
		return nil
	}
	handle, _, _ := pacerCreateTimer.Call(0, 0, highResolution, timerModifyState|windows.SYNCHRONIZE)
	if handle == 0 {
		return nil
	}
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		windows.CloseHandle(windows.Handle(handle))
		return nil
	}
	t := &videoWaitableTimer{handles: [2]windows.Handle{event, windows.Handle(handle)}, done: make(chan struct{})}
	t.stop = context.AfterFunc(ctx, func() {
		_ = windows.SetEvent(event)
		close(t.done)
	})
	return t
}

// Wait on this sender rather than routing the timer through the runtime's
// shared netpoller. A short deadline must not require a busy loop.
func (t *videoWaitableTimer) waitUntil(deadline time.Time, now func() time.Time) bool {
	for remaining := deadline.Sub(now()); remaining > 0; remaining = deadline.Sub(now()) {
		due := -int64((remaining + 99*time.Nanosecond) / (100 * time.Nanosecond))
		if ok, _, _ := pacerSetTimer.Call(uintptr(t.handles[1]), uintptr(unsafe.Pointer(&due)), 0, 0, 0, 0); ok == 0 {
			return false
		}
		event, err := windows.WaitForMultipleObjects(t.handles[:], false, windows.INFINITE)
		if err != nil || (event != windows.WAIT_OBJECT_0 && event != windows.WAIT_OBJECT_0+1) {
			return false
		}
		if event == windows.WAIT_OBJECT_0 {
			return true
		}
	}
	return true
}

func (t *videoWaitableTimer) close() {
	if !t.stop() {
		<-t.done
	}
	for _, handle := range t.handles {
		_ = windows.CloseHandle(handle)
	}
}
