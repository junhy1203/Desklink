package main

import (
	"encoding/binary"
	"slices"
	"testing"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/nack"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/srtp/v3"
)

func TestAV1RepairCopiesAreBounded(t *testing.T) {
	trace := new(videoDiagnostics)
	s := &rtxSendOrder{trace: trace}
	var repairSequences []uint16
	writer := s.BindLocalStream(&interceptor.StreamInfo{
		MimeType: "video/AV1", SSRC: 1, SSRCRetransmission: 2, PayloadTypeRetransmission: 46,
	}, interceptor.RTPWriterFunc(func(h *rtp.Header, _ []byte, _ interceptor.Attributes) (int, error) {
		if h.SSRC == 2 {
			repairSequences = append(repairSequences, h.SequenceNumber)
		}
		return 2, nil
	}))
	var original uint16
	send := func(ssrc uint32, count int) {
		t.Helper()
		for i := 0; i < count; i++ {
			original++
			if _, err := writer.Write(&rtp.Header{SSRC: ssrc}, binary.BigEndian.AppendUint16(nil, original), nil); err != nil {
				t.Fatal(err)
			}
		}
	}
	send(1, 127)
	send(2, 1)
	if len(repairSequences) != 1 {
		t.Fatal("duplicated repair without budget")
	}
	send(1, 1)
	send(2, 1)
	if len(repairSequences) != 3 {
		t.Fatal("missing budgeted repair")
	}
	send(1, 128*12)
	send(2, 12)
	if len(repairSequences) != 23 || trace.rtxSent.Load() != 23 {
		t.Fatalf("expected 23 repair transmissions, got %d", len(repairSequences))
	}
	for i := 1; i < len(repairSequences); i++ {
		if repairSequences[i] != repairSequences[i-1]+1 {
			t.Fatal("repair copies did not have consecutive sequence numbers")
		}
	}
}

func TestObsoleteAndDuplicateRepairsAreSkipped(t *testing.T) {
	var sent []uint16
	writer := (&rtxSendOrder{}).BindLocalStream(&interceptor.StreamInfo{
		MimeType: "video/H264", SSRC: 1, SSRCRetransmission: 2, PayloadTypeRetransmission: 46,
	}, interceptor.RTPWriterFunc(func(h *rtp.Header, payload []byte, _ interceptor.Attributes) (int, error) {
		if h.SSRC == 2 {
			sent = append(sent, binary.BigEndian.Uint16(payload))
		}
		return len(payload), nil
	}))
	write := func(ssrc, timestamp uint32, original uint16) {
		t.Helper()
		if _, err := writer.Write(&rtp.Header{SSRC: ssrc, Timestamp: timestamp}, binary.BigEndian.AppendUint16(nil, original), nil); err != nil {
			t.Fatal(err)
		}
	}
	write(1, 100000, 0)
	write(2, 30000, 1)
	write(2, 50000, 2)
	write(2, 50000, 2)
	write(2, 90000, 3)
	if len(sent) != 2 || sent[0] != 2 || sent[1] != 3 {
		t.Fatalf("sent repairs %v, want [2 3]", sent)
	}
}

func TestAV1BulkNACKReservesBudgetForRequestedRepairs(t *testing.T) {
	const primary, repair = 1, 2
	s := &rtxSendOrder{}
	var repaired []uint16
	writer := s.BindLocalStream(&interceptor.StreamInfo{
		MimeType: "video/AV1", SSRC: primary, SSRCRetransmission: repair, PayloadTypeRetransmission: 46,
	}, interceptor.RTPWriterFunc(func(h *rtp.Header, payload []byte, _ interceptor.Attributes) (int, error) {
		if h.SSRC == repair {
			repaired = append(repaired, binary.BigEndian.Uint16(payload))
		}
		return len(payload), nil
	}))
	for range 128 * repairCopyCredits {
		if _, err := writer.Write(&rtp.Header{SSRC: primary}, []byte{1}, nil); err != nil {
			t.Fatal(err)
		}
	}
	nack := &rtcp.TransportLayerNack{MediaSSRC: primary, Nacks: []rtcp.NackPair{{PacketID: 301, LostPackets: 0x7f}}}
	raw, err := nack.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	reader := s.BindRTCPReader(interceptor.RTCPReaderFunc(func(buf []byte, attrs interceptor.Attributes) (int, interceptor.Attributes, error) {
		return copy(buf, raw), attrs, nil
	}))
	if _, _, err := reader.Read(make([]byte, len(raw)), nil); err != nil {
		t.Fatal(err)
	}
	for original := uint16(301); original <= 308; original++ {
		payload := binary.BigEndian.AppendUint16(nil, original)
		if _, err := writer.Write(&rtp.Header{SSRC: repair}, payload, nil); err != nil {
			t.Fatal(err)
		}
	}
	if len(repaired) != repairCopyCredits {
		t.Fatalf("bulk loss retransmitted %v, want one copy of each requested packet", repaired)
	}
}

func TestAV1BulkRepairsDrainWithoutDiscardingRequestedPackets(t *testing.T) {
	const primary, repair = 1, 2
	trace := new(videoDiagnostics)
	order := &rtxSendOrder{trace: trace, ctx: t.Context()}
	order.bulkLossUntil.Store(time.Now().Add(time.Second).UnixNano())
	writes := make(chan uint16, 12)
	writer := order.BindLocalStream(&interceptor.StreamInfo{
		MimeType: "video/AV1", SSRC: primary, SSRCRetransmission: repair, PayloadTypeRetransmission: 46,
	}, interceptor.RTPWriterFunc(func(h *rtp.Header, payload []byte, _ interceptor.Attributes) (int, error) {
		writes <- binary.BigEndian.Uint16(payload)
		return len(payload), nil
	}))
	for i := range cap(writes) {
		payload := make([]byte, videoPacketWireBytes-videoPacketOverhead)
		binary.BigEndian.PutUint16(payload, uint16(i))
		if _, err := writer.Write(&rtp.Header{SSRC: repair}, payload, nil); err != nil {
			t.Fatal(err)
		}
	}
	deadline := time.NewTimer(time.Second)
	defer deadline.Stop()
	for i := range cap(writes) {
		select {
		case original := <-writes:
			if original != uint16(i) {
				t.Fatalf("repaired packet %d out of order, want %d", original, i)
			}
		case <-deadline.C:
			t.Fatalf("no repair for original %d", i)
		}
	}
}

func TestVideoRTPDiagnosticsCountsZeroByteWrites(t *testing.T) {
	trace := new(videoDiagnostics)
	writer := (&rtxSendOrder{trace: trace}).BindLocalStream(&interceptor.StreamInfo{MimeType: "video/AV1"},
		interceptor.RTPWriterFunc(func(*rtp.Header, []byte, interceptor.Attributes) (int, error) { return 0, nil }))
	if _, err := writer.Write(&rtp.Header{}, []byte{1}, nil); err != nil {
		t.Fatal(err)
	}
	if trace.rtpWriteFailed.Load() != 1 {
		t.Fatal("missing diagnostic for a dropped video RTP write")
	}
}

func TestVideoDefersRepairsUntilFreshMediaFundsThem(t *testing.T) {
	for _, mime := range []string{"video/AV1", "video/H264", "video/H265"} {
		t.Run(mime, func(t *testing.T) { testDeferredRepairs(t, mime) })
	}
}

func testDeferredRepairs(t *testing.T, mime string) {
	const primary, repair = 1, 2
	const packets, packetSize = 27, 1200
	trace := new(videoDiagnostics)
	s := &rtxSendOrder{ctx: t.Context(), trace: trace}
	type repairWrite struct{ sequence, original uint16 }
	writes := make(chan repairWrite, packets+2)
	writer := s.BindLocalStream(&interceptor.StreamInfo{
		MimeType: mime, SSRC: primary, SSRCRetransmission: repair, PayloadTypeRetransmission: 46,
	}, interceptor.RTPWriterFunc(func(h *rtp.Header, payload []byte, _ interceptor.Attributes) (int, error) {
		if h.SSRC == repair {
			writes <- repairWrite{h.SequenceNumber, binary.BigEndian.Uint16(payload)}
		}
		return len(payload), nil
	}))
	payload := make([]byte, packetSize)
	for original := uint16(1); original <= packets; original++ {
		binary.BigEndian.PutUint16(payload, original)
		if _, err := writer.Write(&rtp.Header{SSRC: repair}, payload, nil); err != nil {
			t.Fatal(err)
		}
	}
	sent := 24 * 1200 / (packetSize + 12)
	if trace.rtxSent.Load() != uint64(sent) || trace.rtxDeferred.Load() != uint64(packets-sent) {
		t.Fatalf("initial RTX sent=%d deferred=%d", trace.rtxSent.Load(), trace.rtxDeferred.Load())
	}
	// Duplicate NACK and a reused buffer before the pending writes drain.
	if _, err := writer.Write(&rtp.Header{SSRC: repair}, payload, nil); err != nil {
		t.Fatal(err)
	}
	clear(payload)
	for range (packets - sent) * 8 {
		if _, err := writer.Write(&rtp.Header{SSRC: primary, Timestamp: 9000}, payload, nil); err != nil {
			t.Fatal(err)
		}
	}
	timeout := time.NewTimer(time.Second)
	defer timeout.Stop()
	var last uint16
	for original := uint16(1); original <= packets; original++ {
		select {
		case got := <-writes:
			if got.original != original || (original != 1 && got.sequence != last+1) {
				t.Fatalf("repair %+v after RTP sequence %d, want original packet %d", got, last, original)
			}
			last = got.sequence
		case <-timeout.C:
			t.Fatalf("requested original packet %d was not repaired", original)
		}
	}
	if trace.rtxDeferred.Load() != uint64(packets-sent) {
		t.Fatal("duplicate requests were enqueued")
	}
}

func TestAV1DeferredRepairDoesNotSendAfterItsRTPWindow(t *testing.T) {
	const primary, repair = 1, 2
	trace := new(videoDiagnostics)
	s := &rtxSendOrder{ctx: t.Context(), trace: trace}
	writer := s.BindLocalStream(&interceptor.StreamInfo{
		MimeType: "video/AV1", SSRC: primary, SSRCRetransmission: repair, PayloadTypeRetransmission: 46,
	}, interceptor.RTPWriterFunc(func(_ *rtp.Header, payload []byte, _ interceptor.Attributes) (int, error) {
		return len(payload), nil
	}))
	payload := make([]byte, 1200)
	for original := uint16(1); original <= 24; original++ {
		binary.BigEndian.PutUint16(payload, original)
		if _, err := writer.Write(&rtp.Header{SSRC: repair}, payload, nil); err != nil {
			t.Fatal(err)
		}
	}
	if trace.rtxDeferred.Load() != 1 {
		t.Fatal("expected a pending repair")
	}
	for range 8 {
		if _, err := writer.Write(&rtp.Header{SSRC: primary, Timestamp: maxRepairAge + 1}, payload, nil); err != nil {
			t.Fatal(err)
		}
	}
	deadline := time.Now().Add(time.Second)
	for trace.rtxDeferredExpired.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if trace.rtxDeferredExpired.Load() != 1 || trace.rtxSent.Load() != 23 {
		t.Fatalf("expired=%d, sent=%d", trace.rtxDeferredExpired.Load(), trace.rtxSent.Load())
	}
}

func TestAV1BulkLossPrioritizesCompletedSequence(t *testing.T) {
	const primary, repair = 1, 2
	trace := new(videoDiagnostics)
	s := &rtxSendOrder{ctx: t.Context(), trace: trace}
	var repairs []uint16
	writer := s.BindLocalStream(&interceptor.StreamInfo{
		MimeType: "video/AV1", SSRC: primary, SSRCRetransmission: repair, PayloadTypeRetransmission: 46,
	}, interceptor.RTPWriterFunc(func(h *rtp.Header, payload []byte, _ interceptor.Attributes) (int, error) {
		if h.SSRC == repair {
			repairs = append(repairs, binary.BigEndian.Uint16(payload))
		}
		return len(payload), nil
	}))
	s.bulkLossUntil.Store(time.Now().Add(time.Minute).UnixNano())
	send := func(ssrc uint32, ts uint32, marker bool, payload []byte) {
		t.Helper()
		if _, err := writer.Write(&rtp.Header{SSRC: ssrc, Timestamp: ts, Marker: marker}, payload, nil); err != nil {
			t.Fatal(err)
		}
	}
	send(primary, 20000, false, []byte{8, 0})
	send(repair, 10000, false, []byte{0, 1}) // A partial new sequence cannot replace older media.
	send(primary, 20000, true, []byte{0, 0})
	send(repair, 10000, false, []byte{0, 2}) // Older sequence during bulk loss.
	send(repair, 15000, false, []byte{0, 3}) // Recent packet has not reached cutoff.
	send(repair, 20000, false, []byte{0, 4}) // The recovery frame itself can be repaired.
	s.bulkLossUntil.Store(0)
	send(repair, 10000, false, []byte{0, 5}) // Outside bulk loss, repair ordinary misses.
	if !slices.Equal(repairs, []uint16{1, 3, 4, 5}) || trace.rtxSuperseded.Load() != 1 {
		t.Fatalf("repairs=%v superseded=%d", repairs, trace.rtxSuperseded.Load())
	}
}

func TestRTXSendOrderWithSRTPReplayProtection(t *testing.T) {
	const (
		primarySSRC = 1
		repairSSRC  = 2
		primaryPT   = 45
		repairPT    = 46
		older       = 100
		newer       = 2500
	)
	key, salt := make([]byte, 16), make([]byte, 12)
	profile := srtp.ProtectionProfileAeadAes128Gcm
	send, err := srtp.CreateContext(key, salt, profile)
	if err != nil {
		t.Fatal(err)
	}
	receive, err := srtp.CreateContext(key, salt, profile, srtp.SRTPReplayProtection(1024))
	if err != nil {
		t.Fatal(err)
	}
	responder, err := nack.NewResponderInterceptor(nack.ResponderSize(8192))
	if err != nil {
		t.Fatal(err)
	}
	registry := &interceptor.Registry{}
	registry.Add(&rtxSendOrder{})
	registry.Add(responder)
	chain, err := registry.Build("")
	if err != nil {
		t.Fatal(err)
	}
	defer chain.Close()

	info := &interceptor.StreamInfo{
		MimeType: "video/H264",
		SSRC:     primarySSRC, SSRCRetransmission: repairSSRC,
		PayloadType: primaryPT, PayloadTypeRetransmission: repairPT,
		RTCPFeedback: []interceptor.RTCPFeedback{{Type: "nack"}},
	}
	repairs := make(chan []byte, 2)
	writer := chain.BindLocalStream(info, interceptor.RTPWriterFunc(
		func(header *rtp.Header, payload []byte, _ interceptor.Attributes) (int, error) {
			plain, err := (&rtp.Packet{Header: *header, Payload: payload}).Marshal()
			if err != nil {
				return 0, err
			}
			wire, err := send.EncryptRTP(nil, plain, nil)
			if err != nil {
				return 0, err
			}
			if header.SSRC == repairSSRC {
				repairs <- wire
			} else if header.SequenceNumber != older && header.SequenceNumber != newer {
				_, err = receive.DecryptRTP(nil, wire, nil)
			}
			return len(wire), err
		},
	))
	for seq := uint16(older); seq <= newer; seq++ {
		header := &rtp.Header{Version: 2, SSRC: primarySSRC, PayloadType: primaryPT, SequenceNumber: seq}
		if _, err := writer.Write(header, []byte{42}, nil); err != nil {
			t.Fatalf("primary sequence %d: %v", seq, err)
		}
	}
	t.Logf("delivered %d primary packets", newer-older-1)

	var feedback []byte
	reader := chain.BindRTCPReader(interceptor.RTCPReaderFunc(
		func(buf []byte, attrs interceptor.Attributes) (int, interceptor.Attributes, error) {
			return copy(buf, feedback), attrs, nil
		},
	))
	var previousRepair uint16
	for attempt, original := range []uint16{newer, older, older} {
		if attempt == 2 {
			time.Sleep(repairRetryInterval + 10*time.Millisecond)
		}
		feedback, err = (&rtcp.TransportLayerNack{
			MediaSSRC: primarySSRC,
			Nacks:     []rtcp.NackPair{{PacketID: original}},
		}).Marshal()
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err := reader.Read(make([]byte, 1500), nil); err != nil {
			t.Fatal(err)
		}
		var wire []byte
		select {
		case wire = <-repairs:
		case <-time.After(time.Second):
			t.Fatalf("no repair for original sequence %d", original)
		}
		var header rtp.Header
		plain, err := receive.DecryptRTP(nil, wire, &header)
		t.Logf("original sequence %d, RTX sequence %d, decrypt error %v", original, header.SequenceNumber, err)
		if err != nil {
			t.Fatal(err)
		}
		if attempt > 0 && header.SequenceNumber != previousRepair+1 {
			t.Fatalf("RTX sequence %d did not advance from %d", header.SequenceNumber, previousRepair)
		}
		previousRepair = header.SequenceNumber
		var packet rtp.Packet
		if err := packet.Unmarshal(plain); err != nil {
			t.Fatal(err)
		}
		if packet.SSRC != repairSSRC || packet.PayloadType != repairPT || len(packet.Payload) != 3 ||
			binary.BigEndian.Uint16(packet.Payload) != original || packet.Payload[2] != 42 {
			t.Fatalf("incorrect repair for original sequence %d: %+v", original, packet)
		}
	}
}
