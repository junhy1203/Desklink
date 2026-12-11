package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestVideoDiagnosticsCountsPublishDeadlineMisses(t *testing.T) {
	trace := new(videoDiagnostics)
	const period = 12500 * time.Microsecond
	for _, elapsed := range []time.Duration{period, 20 * time.Millisecond, 26 * time.Millisecond} {
		trace.recordPublish(framePublishSample{elapsed: elapsed, framePeriod: period})
	}
	if got := trace.latePublish.Load(); got != 2 {
		t.Errorf("frames over one period: got %d, want 2", got)
	}
	if got := trace.veryLatePublish.Load(); got != 1 {
		t.Errorf("frames over two periods: got %d, want 1", got)
	}
	trace.origin = time.Now().Add(-time.Second)
	trace.lastSent.Store(int64(975 * time.Millisecond))
	trace.published(1200, period)
	if got := trace.lateGaps.Load(); got != 1 {
		t.Errorf("gaps over one and a half periods: got %d, want 1", got)
	}
}

func TestVideoDiagnosticsKeepsTimingFromTheSameFrame(t *testing.T) {
	trace := new(videoDiagnostics)
	slow := framePublishSample{elapsed: 2 * time.Second, rtpWrite: 1900 * time.Millisecond, bytes: 1200, packets: 1}
	trace.recordPublish(slow)
	trace.recordPublish(framePublishSample{elapsed: 100 * time.Millisecond, pacerWait: 80 * time.Millisecond, bytes: 4000, packets: 4})
	if got := trace.worstPublish.Swap(nil); got == nil || *got != slow {
		t.Fatalf("unexpected timing for slowest frame: %+v", got)
	}
	quick := framePublishSample{elapsed: 8 * time.Millisecond, bytes: 2000, packets: 2}
	trace.recordPublish(quick)
	if got := trace.worstPublish.Swap(nil); got == nil || *got != quick {
		t.Fatalf("next diagnostic interval carried forward an earlier peak: %+v", got)
	}
}

func TestVideoDiagnosticsRecordsTheSlowUDPPacket(t *testing.T) {
	trace := new(videoDiagnostics)
	at := time.Now()
	trace.recordUDPWrite(at, time.Millisecond, 10, 1200)
	if trace.slowUDPWrite.Load() != nil {
		t.Fatal("routine UDP write was recorded as a stall")
	}
	trace.recordUDPWrite(at, 8*time.Millisecond, 11, 2400)
	trace.recordUDPWrite(at.Add(time.Second), 6*time.Millisecond, 12, 3600)
	if got := trace.slowUDPWrite.Swap(nil); got == nil || !got.At.Equal(at) ||
		got.ElapsedUs != 8000 || got.Sequence != 11 || got.RTPTimestamp != 2400 {
		t.Fatalf("wrong packet attributed to the UDP stall: %+v", got)
	}
}

func TestVideoPacketPathDistinguishesHostWriteResults(t *testing.T) {
	path := &videoPacketPath{origin: time.Now()}
	const timestamp = 90000
	path.hostWrite(65535, path.begin(65535, timestamp), true)
	path.hostWrite(0, path.begin(0, timestamp+1500), false)
	path.begin(1, timestamp+3000)
	for _, seq := range []uint16{65535, 0, 1, 2} {
		path.nack(seq)
	}
	sample := path.sample()
	if sample == nil {
		t.Fatal("missing packet path report")
	}
	for stage, seq := range map[string]uint16{
		pathAfterHostWrite: 65535, pathHostWriteFailed: 0, pathHostWritePending: 1, pathNoRecentHostPacket: 2,
	} {
		report := sample.Evidence[stage]
		if report.NACKs != 1 || report.Sequence != seq {
			t.Errorf("%s: %+v", stage, report)
		}
	}
	if path.sample() != nil {
		t.Fatal("previous interval was not cleared")
	}
}

func TestVideoDiagnosticsRotatesLocalLog(t *testing.T) {
	path := filepath.Join(t.TempDir(), "diagnostics", "video.jsonl")
	for _, marker := range []byte{'a', 'b', 'c'} {
		if err := appendVideoDiagnostic(path, bytes.Repeat([]byte{marker}, videoDiagnosticFileLimit)); err != nil {
			t.Fatal(err)
		}
	}
	for _, file := range []struct {
		name string
		want byte
	}{{path, 'c'}, {path + ".1", 'b'}} {
		data, err := os.ReadFile(file.name)
		if err != nil || len(data) != videoDiagnosticFileLimit || data[0] != file.want {
			t.Fatalf("unexpected rotated file %s: %d bytes, %v", filepath.Base(file.name), len(data), err)
		}
	}
}
