package main

import (
	"context"
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

// Diagnostics contain counts and timings only. Keep two bounded files in the
// host user's profile so a disconnect does not erase the preceding samples.
const videoDiagnosticFileLimit = 8 << 20

const videoDiagnosticsMessageLimit = 1024

var videoDiagnosticFileMu sync.Mutex

type videoDiagnostics struct {
	path, session      string
	origin             time.Time
	generated          atomic.Uint64
	sent               atomic.Uint64
	bytes              atomic.Uint64
	lastSent           atomic.Int64
	maxGap             atomic.Int64
	lateGaps           atomic.Uint64
	priorityClass      atomic.Uint32
	slowUDPWrite       atomic.Pointer[videoUDPWriteSample]
	supplyGap          atomic.Int64
	worstPublish       atomic.Pointer[framePublishSample]
	latePublish        atomic.Uint64
	veryLatePublish    atomic.Uint64
	reports            atomic.Uint64
	highestSeq         atomic.Uint32
	jitter             atomic.Uint32
	packetLoss         atomic.Uint32
	pli                atomic.Uint64
	nack               atomic.Uint64
	rtxSent            atomic.Uint64
	rtxSuperseded      atomic.Uint64
	spreadFrames       atomic.Uint64
	rtxDeferred        atomic.Uint64
	rtxDeferredExpired atomic.Uint64
	rtxDeferredFull    atomic.Uint64
	rtpWriteFailed     atomic.Uint64
	primaryRTPPackets  atomic.Uint64
	primaryRTPBytes    atomic.Uint64
	repairRTPBytes     atomic.Uint64
	viewer             atomic.Pointer[viewerVideoSample]
	packetPath         *videoPacketPath
}

type framePublishSample struct {
	elapsed, pacerWait, pacerScheduled, pacerOvershoot time.Duration
	rtpWrite, longestRTPWrite, framePeriod             time.Duration
	bytes, packets, pacerWaits                         uint64
	longestWriteAt                                     time.Time
	longestWriteSequence                               uint16
	rtpTimestamp                                       uint32
}

type videoUDPWriteSample struct {
	At           time.Time
	ElapsedUs    int64
	Sequence     uint16
	RTPTimestamp uint32
}

func (t *videoDiagnostics) recordUDPWrite(at time.Time, elapsed time.Duration, sequence uint16, timestamp uint32) {
	if elapsed < 2*time.Millisecond {
		return
	}
	us := elapsed.Microseconds()
	peak := t.slowUDPWrite.Load()
	if peak != nil && peak.ElapsedUs >= us {
		return
	}
	sample := &videoUDPWriteSample{at.UTC(), us, sequence, timestamp}
	for !t.slowUDPWrite.CompareAndSwap(peak, sample) {
		peak = t.slowUDPWrite.Load()
		if peak != nil && peak.ElapsedUs >= us {
			return
		}
	}
}

type framePublishDiagnostic struct {
	Bytes, Packets                                           uint64
	PacerWaitUs, PacerOvershootUs, RTPWriteUs, MaxRTPWriteUs int64
	PacerScheduledUs                                         int64
	PacerWaits                                               uint64
	OtherPublishUs                                           int64
	FramePeriodUs                                            int64
	MaxRTPWriteAt                                            time.Time
	MaxRTPWriteSequence                                      uint16
	RTPTimestamp                                             uint32
}

func (t *videoDiagnostics) recordPublish(frame framePublishSample) {
	if frame.framePeriod > 0 && frame.elapsed > frame.framePeriod {
		t.latePublish.Add(1)
		if frame.elapsed > 2*frame.framePeriod {
			t.veryLatePublish.Add(1)
		}
	}
	peak := t.worstPublish.Load()
	if peak != nil && frame.elapsed <= peak.elapsed {
		return
	}
	sample := frame
	for {
		if t.worstPublish.CompareAndSwap(peak, &sample) {
			return
		}
		peak = t.worstPublish.Load()
		if peak != nil && frame.elapsed <= peak.elapsed {
			return
		}
	}
}

type viewerVideoSample struct {
	IntervalMs          int    `json:"intervalMs"`
	Received            *int   `json:"received,omitempty"`
	Decoded             *int   `json:"decoded,omitempty"`
	Presented           *int   `json:"presented,omitempty"`
	Lost                int    `json:"lost"`
	PacketCount         int    `json:"packets"`
	PacketsLostTotal    *int64 `json:"packetsLostTotal,omitempty"`
	RTXReceived         *int   `json:"retransmittedPacketsReceived,omitempty"`
	PacketsDiscarded    *int   `json:"packetsDiscarded,omitempty"`
	PacketAgeMs         *int   `json:"packetAgeMs,omitempty"`
	JitterMs            *int   `json:"jitterMs,omitempty"`
	NACKs               *int   `json:"nacks,omitempty"`
	PLIs                *int   `json:"plis,omitempty"`
	KeyframesDecoded    *int   `json:"keyframesDecoded,omitempty"`
	BufferFrames        *int   `json:"bufferFrames,omitempty"`
	RTTMs               *int   `json:"rttMs,omitempty"`
	BufferMs            *int   `json:"bufferMs,omitempty"`
	BufferTargetMs      *int   `json:"bufferTargetMs,omitempty"`
	BufferMinimumMs     *int   `json:"bufferMinimumMs,omitempty"`
	DecodeMs            *int   `json:"decodeMs,omitempty"`
	PresentationP95Ms   *int   `json:"presentationP95Ms,omitempty"`
	PresentationSamples *int   `json:"presentationSamples,omitempty"`
	DisplayGapMs        *int   `json:"displayGapMs,omitempty"`
	DisplayGaps         *int   `json:"displayGaps,omitempty"`
	RelayProtocol       string `json:"relayProtocol,omitempty"`
	Width               *int   `json:"width,omitempty"`
	Height              *int   `json:"height,omitempty"`
	DroppedFrames       *int   `json:"droppedFrames,omitempty"`
	Freezes             *int   `json:"freezes,omitempty"`
	Hidden              bool   `json:"hidden"`
	receivedAt          time.Time
}

func startVideoDiagnostics(ctx context.Context, path, codec string, quality Quality) *videoDiagnostics {
	if path == "" {
		return nil
	}
	t := &videoDiagnostics{path: path, session: secret(6), origin: time.Now()}
	t.packetPath = &videoPacketPath{origin: t.origin}
	t.write("start", struct {
		Codec string
		Quality
	}{codec, quality})
	go t.sample(ctx)
	return t
}

func (t *videoDiagnostics) write(kind string, details any) {
	if t == nil {
		return
	}
	entry, err := json.Marshal(struct {
		Time    time.Time `json:"time"`
		Session string    `json:"session"`
		Kind    string    `json:"kind"`
		Values  any       `json:"values"`
	}{time.Now().UTC(), t.session, kind, details})
	if err != nil {
		return
	}
	if err = appendVideoDiagnostic(t.path, append(entry, '\n')); err != nil {
		log.Printf("video diagnostics: %v", err)
	}
}

func appendVideoDiagnostic(path string, entry []byte) error {
	videoDiagnosticFileMu.Lock()
	defer videoDiagnosticFileMu.Unlock()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	if info, err := os.Stat(path); err == nil && info.Size()+int64(len(entry)) > videoDiagnosticFileLimit {
		if err := os.Rename(path, path+".1"); err != nil {
			return err
		}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return err
	}
	_, err = f.Write(entry)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	return closeErr
}

func recordPeak(dst *atomic.Int64, d time.Duration) {
	for old := dst.Load(); int64(d) > old; old = dst.Load() {
		if dst.CompareAndSwap(old, int64(d)) {
			return
		}
	}
}

func (t *videoDiagnostics) published(bytes uint64, framePeriod time.Duration) {
	if t == nil {
		return
	}
	t.sent.Add(1)
	t.bytes.Add(bytes)
	now := int64(time.Since(t.origin)) + 1
	if last := t.lastSent.Swap(now); last > 0 {
		gap := time.Duration(now - last)
		recordPeak(&t.maxGap, gap)
		if framePeriod > 0 && gap > framePeriod*3/2 {
			t.lateGaps.Add(1)
		}
	}
}

func (t *videoDiagnostics) sample(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			t.write("end", nil)
			return
		case <-ticker.C:
			last := t.lastSent.Load()
			var ageMs *int64
			if last > 0 {
				age := (int64(time.Since(t.origin)) - last + 1) / int64(time.Millisecond)
				ageMs = &age
			}
			var publishMs int64
			var publish *framePublishDiagnostic
			if peak := t.worstPublish.Swap(nil); peak != nil {
				publishMs = peak.elapsed.Milliseconds()
				if publishMs >= 50 || (peak.framePeriod > 0 && peak.elapsed > peak.framePeriod) {
					publish = &framePublishDiagnostic{
						Bytes: peak.bytes, Packets: peak.packets,
						PacerScheduledUs:    peak.pacerScheduled.Microseconds(),
						PacerWaits:          peak.pacerWaits,
						PacerWaitUs:         peak.pacerWait.Microseconds(),
						PacerOvershootUs:    peak.pacerOvershoot.Microseconds(),
						RTPWriteUs:          peak.rtpWrite.Microseconds(),
						MaxRTPWriteUs:       peak.longestRTPWrite.Microseconds(),
						OtherPublishUs:      max(0, peak.elapsed-peak.pacerWait-peak.rtpWrite).Microseconds(),
						FramePeriodUs:       peak.framePeriod.Microseconds(),
						MaxRTPWriteAt:       peak.longestWriteAt.UTC(),
						MaxRTPWriteSequence: peak.longestWriteSequence,
						RTPTimestamp:        peak.rtpTimestamp,
					}
				}
			}
			viewer := t.viewer.Swap(nil)
			var viewerAgeMs *int64
			if viewer != nil && !viewer.receivedAt.IsZero() {
				age := time.Since(viewer.receivedAt).Milliseconds()
				viewerAgeMs = &age
			}
			t.write("host", struct {
				Generated, Sent, Bytes, RTCPReports, PLI, NACK, RTXSent uint64
				RTXDeferred                                             uint64 `json:",omitempty"`
				RTXDeferredExpired                                      uint64 `json:",omitempty"`
				RTXDeferredFull                                         uint64 `json:",omitempty"`
				RTXSuperseded                                           uint64 `json:",omitempty"`
				SpreadFrames                                            uint64 `json:",omitempty"`
				RTPWriteFailed                                          uint64 `json:",omitempty"`
				PrimaryRTPPackets, PrimaryRTPBytes, RepairRTPBytes      uint64
				HighestSequence, JitterTicks, TotalLost                 uint32
				LastFrameAgeMs                                          *int64
				LongestGapMs, LongestSupplyWaitMs, LongestPublishMs     int64
				GapsOverOneAndHalfPeriods                               uint64
				HostPriorityClass                                       uint32 `json:",omitempty"`
				PublishOverPeriod, PublishOverTwoPeriods                uint64
				Viewer                                                  *viewerVideoSample
				ViewerReportAgeMs                                       *int64                  `json:",omitempty"`
				WorstPublish                                            *framePublishDiagnostic `json:",omitempty"`
				SlowUDPWrite                                            *videoUDPWriteSample    `json:",omitempty"`
				PacketPath                                              *videoPacketPathSample  `json:",omitempty"`
			}{
				t.generated.Swap(0), t.sent.Swap(0), t.bytes.Swap(0), t.reports.Swap(0), t.pli.Swap(0), t.nack.Swap(0), t.rtxSent.Swap(0),
				t.rtxDeferred.Swap(0), t.rtxDeferredExpired.Swap(0), t.rtxDeferredFull.Swap(0),
				t.rtxSuperseded.Swap(0),
				t.spreadFrames.Swap(0),
				t.rtpWriteFailed.Swap(0),
				t.primaryRTPPackets.Swap(0), t.primaryRTPBytes.Swap(0), t.repairRTPBytes.Swap(0),
				t.highestSeq.Load(), t.jitter.Load(), t.packetLoss.Load(), ageMs, t.maxGap.Swap(0) / int64(time.Millisecond),
				t.supplyGap.Swap(0) / int64(time.Millisecond), publishMs,
				t.lateGaps.Swap(0), t.priorityClass.Load(),
				t.latePublish.Swap(0), t.veryLatePublish.Swap(0),
				viewer, viewerAgeMs, publish, t.slowUDPWrite.Swap(nil), t.packetPath.sample(),
			})
		}
	}
}

func (s viewerVideoSample) valid() bool {
	if s.IntervalMs < 100 || s.IntervalMs > 10000 || s.Lost < 0 || s.Lost > 1000000 ||
		s.PacketCount < 0 || s.PacketCount > 1000000 {
		return false
	}
	for _, packets := range []*int{s.RTXReceived, s.PacketsDiscarded, s.NACKs} {
		if packets != nil && (*packets < 0 || *packets > 1000000) {
			return false
		}
	}
	switch s.RelayProtocol {
	case "", "udp", "tcp", "tls", "dtls":
	default:
		return false
	}
	for _, metric := range []*int{s.Received, s.Decoded, s.Presented, s.RTTMs, s.BufferMs, s.BufferTargetMs, s.BufferMinimumMs, s.DecodeMs, s.PresentationP95Ms, s.PresentationSamples,
		s.Width, s.Height, s.DroppedFrames, s.Freezes, s.DisplayGapMs, s.DisplayGaps,
		s.PacketAgeMs, s.JitterMs, s.PLIs, s.KeyframesDecoded, s.BufferFrames} {
		if metric != nil && (*metric < 0 || *metric > 10000) {
			return false
		}
	}
	return true
}
