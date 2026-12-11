package main

import (
	"sync"
	"sync/atomic"
	"time"
)

const (
	packetStarted uint64 = 1 << iota
	packetHostWritten
	packetHostFailed
	packetRelayRead
	packetRelayWritten
	packetRelayFailed
	packetNACKed
	packetExpectedHostRelay
)

const packetPathFlags uint64 = 0xff
const packetPathClockMask uint64 = 0xffffff
const packetPathHistoryMs uint64 = 1250

const (
	pathNoRecentHostPacket = "no_recent_host_packet"
	pathHostWriteFailed    = "host_write_failed"
	pathHostWritePending   = "host_write_pending"
	pathRelayIngressUnseen = "relay_ingress_unseen"
	pathRelayEgressUnseen  = "relay_egress_unseen"
	pathRelayWriteFailed   = "relay_write_failed"
	pathAfterHostWrite     = "after_host_write"
	pathAfterRelayWrite    = "after_relay_write"
)

type packetPathEvidence struct {
	NACKs        uint32
	Sequence     uint16
	RTPTimestamp *uint32 `json:",omitempty"`
	AgeMs        *uint64 `json:",omitempty"`
}

type videoPacketPath struct {
	origin time.Time
	ssrc   atomic.Uint32
	relay  atomic.Bool
	slots  [1 << 16]atomic.Uint64

	mu       sync.Mutex
	evidence map[string]packetPathEvidence
}

// Only primary video SSRCs with diagnostics enabled are tracked. The TURN
// sockets may see packets from either viewer or unrelated allocations.
var hostRelayVideoPaths sync.Map // map[uint32]*videoPacketPath

func (p *videoPacketPath) millis() uint64 {
	return uint64(time.Since(p.origin).Milliseconds())
}

func (p *videoPacketPath) begin(sequence uint16, timestamp uint32) uint64 {
	token := uint64(timestamp)<<32 | (p.millis()&packetPathClockMask)<<8
	flags := packetStarted
	if p.relay.Load() {
		flags |= packetExpectedHostRelay
	}
	p.slots[sequence].Store(token | flags)
	return token
}

func (p *videoPacketPath) hostWrite(sequence uint16, token uint64, written bool) {
	flag := packetHostFailed
	if written {
		flag = packetHostWritten
	}
	slot := &p.slots[sequence]
	for previous := slot.Load(); previous&^packetPathFlags == token; previous = slot.Load() {
		if slot.CompareAndSwap(previous, previous|flag) {
			return
		}
	}
}

func (p *videoPacketPath) relayObservation(sequence uint16, timestamp uint32, flag uint64) {
	slot := &p.slots[sequence]
	for previous := slot.Load(); previous&packetStarted != 0 && uint32(previous>>32) == timestamp; previous = slot.Load() {
		if previous&flag != 0 || slot.CompareAndSwap(previous, previous|flag) {
			return
		}
	}
}

func (p *videoPacketPath) nack(sequence uint16) {
	slot := &p.slots[sequence]
	entry := slot.Load()
	var report packetPathEvidence
	report.Sequence = sequence
	stage := pathNoRecentHostPacket
	for entry&packetStarted != 0 {
		writtenAt := (entry >> 8) & packetPathClockMask
		age := (p.millis() - writtenAt) & packetPathClockMask
		if age > packetPathHistoryMs {
			break
		}
		if entry&packetNACKed != 0 {
			return
		}
		if !slot.CompareAndSwap(entry, entry|packetNACKed) {
			entry = slot.Load()
			continue
		}
		timestamp := uint32(entry >> 32)
		report.RTPTimestamp, report.AgeMs = &timestamp, &age
		switch {
		case entry&packetRelayWritten != 0:
			stage = pathAfterRelayWrite
		case entry&packetRelayFailed != 0:
			stage = pathRelayWriteFailed
		case entry&packetRelayRead != 0:
			stage = pathRelayEgressUnseen
		case entry&packetHostFailed != 0:
			stage = pathHostWriteFailed
		case entry&packetHostWritten == 0:
			stage = pathHostWritePending
		case entry&packetExpectedHostRelay != 0:
			stage = pathRelayIngressUnseen
		default:
			stage = pathAfterHostWrite
		}
		break
	}
	p.mu.Lock()
	if p.evidence == nil {
		p.evidence = make(map[string]packetPathEvidence)
	}
	if first, exists := p.evidence[stage]; exists {
		report = first
	}
	report.NACKs++
	p.evidence[stage] = report
	p.mu.Unlock()
}

type videoPacketPathSample struct {
	SSRC     uint32
	Evidence map[string]packetPathEvidence
}

func (p *videoPacketPath) sample() *videoPacketPathSample {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.evidence) == 0 {
		return nil
	}
	sample := &videoPacketPathSample{SSRC: p.ssrc.Load(), Evidence: p.evidence}
	p.evidence = nil
	return sample
}
