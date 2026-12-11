package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"math/bits"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
)

// The NACK responder caches a prepared RTX header with each original packet.
// Number the repairs at the transport boundary so retries and out-of-order
// requests advance the repair SSRC's own sequence in transmission order.
type rtxSendOrder struct {
	interceptor.NoOp
	ctx           context.Context
	trace         *videoDiagnostics
	videoSSRC     atomic.Uint32
	av1SSRC       atomic.Uint32
	bulkLossUntil atomic.Int64
}

const repairRetryInterval = 30 * time.Millisecond
const maxRepairAge = 67500 // 750 ms at the video RTP clock rate of 90 kHz.
const repairCopyCredits = 8
const bulkRepairWindow = 250 * time.Millisecond
const deferredRepairLimit = 256
const deferredRepairDeadline = 200 * time.Millisecond
const supersededRepairAge = 9000 // 100 ms at the video RTP clock rate.
const repairBatchInterval = time.Millisecond
const repairBatchBytes = 8 * videoPacketWireBytes

type deferredRepair struct {
	header   rtp.Header
	payload  []byte
	original uint16
	expires  time.Time
}

func (s *rtxSendOrder) NewInterceptor(string) (interceptor.Interceptor, error) {
	return s, nil
}

func (s *rtxSendOrder) BindRTCPReader(next interceptor.RTCPReader) interceptor.RTCPReader {
	return interceptor.RTCPReaderFunc(func(buf []byte, attrs interceptor.Attributes) (int, interceptor.Attributes, error) {
		n, attrs, err := next.Read(buf, attrs)
		if err != nil || n == 0 {
			return n, attrs, err
		}
		ssrc := s.videoSSRC.Load()
		if ssrc == 0 {
			return n, attrs, nil
		}
		if attrs == nil {
			attrs = make(interceptor.Attributes)
		}
		packets, parseErr := attrs.GetRTCPPackets(buf[:n])
		if parseErr != nil {
			return n, attrs, nil
		}
		requests := 0
		for _, packet := range packets {
			nack, ok := packet.(*rtcp.TransportLayerNack)
			if !ok || nack.MediaSSRC != ssrc {
				continue
			}
			for _, pair := range nack.Nacks {
				requests += 1 + bits.OnesCount16(uint16(pair.LostPackets))
				if s.trace != nil && s.trace.packetPath != nil {
					pair.Range(func(sequence uint16) bool {
						s.trace.packetPath.nack(sequence)
						return true
					})
				}
			}
		}
		if ssrc == s.av1SSRC.Load() && requests >= repairCopyCredits {
			// This reader runs inside the NACK responder's reader, before it
			// dispatches repair writes. Save its budget for requested packets.
			s.bulkLossUntil.Store(time.Now().Add(bulkRepairWindow).UnixNano())
		}
		return n, attrs, nil
	})
}

func (s *rtxSendOrder) BindLocalStream(info *interceptor.StreamInfo, next interceptor.RTPWriter) interceptor.RTPWriter {
	if !strings.HasPrefix(strings.ToLower(info.MimeType), "video/") {
		return next
	}
	s.videoSSRC.Store(info.SSRC)
	var packetPath *videoPacketPath
	if s.trace != nil && s.trace.packetPath != nil {
		packetPath = s.trace.packetPath
		packetPath.ssrc.Store(info.SSRC)
		hostRelayVideoPaths.LoadOrStore(info.SSRC, packetPath)
		s.trace.write("video-rtp", struct{ SSRC uint32 }{info.SSRC})
	}
	write := func(h *rtp.Header, payload []byte, attrs interceptor.Attributes) (int, error) {
		sequence := h.SequenceNumber
		trackOriginal := packetPath != nil && h.SSRC == info.SSRC && len(payload) != 0
		var token uint64
		if trackOriginal {
			token = packetPath.begin(sequence, h.Timestamp)
		}
		n, err := next.Write(h, payload, attrs)
		if trackOriginal {
			packetPath.hostWrite(sequence, token, n > 0 && err == nil)
			if n > 0 && err == nil {
				s.trace.primaryRTPPackets.Add(1)
				s.trace.primaryRTPBytes.Add(uint64(n))
			}
		}
		if s.trace != nil && len(payload) > 0 && (n == 0 || err != nil) {
			// ICE can log WriteTo errors and return (0, nil); the track only
			// exposes the error to the publisher.
			s.trace.rtpWriteFailed.Add(1)
		}
		return n, err
	}
	if info.SSRCRetransmission == 0 || info.PayloadTypeRetransmission == 0 {
		return interceptor.RTPWriterFunc(write)
	}
	ssrc := info.SSRCRetransmission
	seq := rtp.NewRandomSequencer()
	protectRepairs := strings.EqualFold(info.MimeType, "video/AV1")
	if protectRepairs {
		s.av1SSRC.Store(info.SSRC)
	}
	var primaryCount atomic.Uint32
	var credit atomic.Uint32
	var latestTimestamp atomic.Uint32
	var primaryBytes atomic.Uint64
	var latestAV1Sequence atomic.Uint64
	var startsAV1Sequence bool
	var sequenceTimestamp uint32
	// Allow isolated losses to be repaired immediately. During bulk loss,
	// reserve most of the link for fresh pictures and control traffic.
	const burstBytes = 24 * 1200
	const primaryBytesPerRepairByte = 8
	var accountedBytes uint64
	budget := uint64(burstBytes)
	var mu sync.Mutex
	var lastRepair [8192]struct {
		original uint16
		sent     time.Time
	}
	var pending []deferredRepair
	var pendingOriginal = make(map[uint16]bool)
	draining := false
	var batchClock videoPacerClock
	var nextBatch time.Time
	batchBytes := uint64(0)
	// Called under mu. A late wake begins one batch without accumulating
	// credit for missed wakeups.
	batchAvailable := func(cost uint64) bool {
		now := batchClock.now()
		if !now.Before(nextBatch) {
			nextBatch = now.Add(repairBatchInterval)
			batchBytes = repairBatchBytes
		}
		return cost <= batchBytes
	}
	refill := func() {
		earned := (primaryBytes.Load() - accountedBytes) / primaryBytesPerRepairByte
		accountedBytes += earned * primaryBytesPerRepairByte
		budget = min(burstBytes, budget+earned)
	}
	writeRepair := func(h rtp.Header, payload []byte, attrs interceptor.Attributes) (int, error) {
		budget -= uint64(len(payload) + 12)
		h.SequenceNumber = seq.NextSequenceNumber()
		n, err := write(&h, payload, attrs)
		if n > 0 && err == nil && s.trace != nil {
			s.trace.rtxSent.Add(1)
			s.trace.repairRTPBytes.Add(uint64(n))
		}
		return n, err
	}
	expired := func(h *rtp.Header) bool {
		return int32(latestTimestamp.Load()-h.Timestamp) > maxRepairAge
	}
	superseded := func(h *rtp.Header, now time.Time) bool {
		anchor := latestAV1Sequence.Load()
		return protectRepairs && anchor != 0 && now.UnixNano() < s.bulkLossUntil.Load() &&
			int32(uint32(anchor>>1)-h.Timestamp) > 0 &&
			int32(latestTimestamp.Load()-h.Timestamp) >= supersededRepairAge
	}
	drain := func() {
		ticker := time.NewTicker(repairBatchInterval)
		defer ticker.Stop()
		for {
			select {
			case <-s.ctx.Done():
				return
			case <-ticker.C:
			}
			mu.Lock()
			for len(pending) > 0 && s.ctx.Err() == nil {
				item := pending[0]
				now := time.Now()
				oldSequence := superseded(&item.header, now)
				stale := oldSequence || !now.Before(item.expires) || expired(&item.header)
				refill()
				cost := uint64(len(item.payload) + 12)
				wire := uint64(len(item.payload) + videoPacketOverhead)
				if !stale && (cost > budget || !batchAvailable(wire)) {
					break
				}
				delete(pendingOriginal, item.original)
				pending[0] = deferredRepair{}
				pending = pending[1:]
				if stale {
					if s.trace != nil {
						if oldSequence {
							s.trace.rtxSuperseded.Add(1)
						} else {
							s.trace.rtxDeferredExpired.Add(1)
						}
					}
					continue
				}
				// Lower writers only consume RTP headers and payload here.
				// The original callback's attributes and buffers are borrowed.
				batchBytes -= wire
				if n, err := writeRepair(item.header, item.payload, nil); n > 0 && err == nil {
					record := &lastRepair[int(item.original)%len(lastRepair)]
					record.original, record.sent = item.original, now
				}
			}
			empty := len(pending) == 0
			if empty {
				pending = nil
				draining = false
			}
			mu.Unlock()
			if empty {
				return
			}
		}
	}
	return interceptor.RTPWriterFunc(func(h *rtp.Header, payload []byte, attrs interceptor.Attributes) (int, error) {
		if h.SSRC != ssrc {
			if h.SSRC == info.SSRC {
				latestTimestamp.Store(h.Timestamp)
				primaryBytes.Add(uint64(len(payload) + 12))
				if protectRepairs && len(payload) != 0 && payload[0]&8 != 0 {
					startsAV1Sequence = true
					sequenceTimestamp = h.Timestamp
				}
			}
			// One extra repair per 128 primary packets, with at most eight
			// saved credits for a burst of missing packets.
			if protectRepairs && h.SSRC == info.SSRC && primaryCount.Add(1)%128 == 0 && credit.Load() < repairCopyCredits {
				credit.Add(1)
			}
			n, err := write(h, payload, attrs)
			if h.SSRC == info.SSRC {
				if sequenceTimestamp != h.Timestamp || n == 0 || err != nil {
					startsAV1Sequence = false
				}
				if startsAV1Sequence && h.Marker {
					// Record a usable restart boundary only after all of
					// that picture has been written. Repairs within the
					// new sequence still use the same budget and queue.
					latestAV1Sequence.Store(uint64(h.Timestamp)<<1 | 1)
					startsAV1Sequence = false
				}
			}
			return n, err
		}
		mu.Lock()
		defer mu.Unlock()
		if len(payload) < 2 || expired(h) {
			return 0, nil
		}
		original := binary.BigEndian.Uint16(payload)
		record := &lastRepair[int(original)%len(lastRepair)]
		now := time.Now()
		if superseded(h, now) {
			if s.trace != nil {
				s.trace.rtxSuperseded.Add(1)
			}
			return 0, nil
		}
		if pendingOriginal[original] || (record.original == original && now.Sub(record.sent) < repairRetryInterval) {
			return 0, nil
		}
		refill()
		cost := uint64(len(payload) + 12)
		wire := uint64(len(payload) + videoPacketOverhead)
		canQueue := protectRepairs && s.ctx != nil && s.ctx.Err() == nil && wire <= repairBatchBytes
		batch := canQueue && now.UnixNano() < s.bulkLossUntil.Load()
		if cost > budget || len(pending) != 0 || (batch && !batchAvailable(wire)) {
			// Preserve requested AV1 fragments through a short token shortage.
			// The queue spends only the existing budget earned by primary RTP.
			if canQueue {
				if len(pending) >= deferredRepairLimit {
					if s.trace != nil {
						s.trace.rtxDeferredFull.Add(1)
					}
					return 0, nil
				}
				pending = append(pending, deferredRepair{
					header: h.Clone(), payload: bytes.Clone(payload),
					original: original, expires: now.Add(deferredRepairDeadline),
				})
				pendingOriginal[original] = true
				if s.trace != nil {
					s.trace.rtxDeferred.Add(1)
				}
				if !draining {
					draining = true
					go drain()
				}
			}
			return 0, nil
		}
		if batch {
			batchBytes -= wire
		}
		n, err := writeRepair(*h, payload, attrs)
		// A lost first repair can invalidate subsequent AV1 reference frames
		// before the next NACK round trip. Send the same OSN with a fresh RTX
		// sequence while it is still useful to the current picture.
		if n > 0 && err == nil {
			record.original, record.sent = original, now
			if protectRepairs && credit.Load() > 0 && cost <= budget &&
				time.Now().UnixNano() >= s.bulkLossUntil.Load() {
				credit.Add(^uint32(0))
				_, _ = writeRepair(*h, payload, attrs)
			}
		}
		return n, err
	})
}

func (s *rtxSendOrder) UnbindLocalStream(info *interceptor.StreamInfo) {
	if !s.videoSSRC.CompareAndSwap(info.SSRC, 0) {
		return
	}
	if s.trace != nil && s.trace.packetPath != nil {
		hostRelayVideoPaths.CompareAndDelete(info.SSRC, s.trace.packetPath)
	}
}
