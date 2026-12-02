package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"testing"
	"time"

	"github.com/pion/rtp"
)

type packetCapture struct{ packets []*rtp.Packet }

func (c *packetCapture) WriteRTP(p *rtp.Packet) error {
	c.packets = append(c.packets, p.Clone())
	return nil
}

func TestKeyframeRecoveryWaitsForPeriodicIDR(t *testing.T) {
	start := time.Now()
	r := keyframeRecovery{lastRestart: start}
	if r.shouldRestart(start.Add(14*time.Second)) || r.shouldRestart(start.Add(15*time.Second)) {
		t.Fatal("a new or early request should wait for the normal IDR")
	}
	if !r.shouldRestart(start.Add(16 * time.Second)) {
		t.Fatal("requests continuing past the normal IDR should refresh the capture")
	}
	r = keyframeRecovery{lastRestart: start.Add(16 * time.Second)}
	if r.shouldRestart(start.Add(17*time.Second)) || r.shouldRestart(start.Add(19*time.Second)) {
		t.Fatal("restart cooldown must suppress continued requests")
	}
	if r.shouldRestart(start.Add(33 * time.Second)) {
		t.Fatal("an isolated request after the pause should wait again")
	}
}

func TestVideoFrameDelayRecoversAfterSustainedBacklog(t *testing.T) {
	start := time.Now()
	delay := new(videoFrameDelay)
	first := ^uint32(0) - 1500
	for i := 0; i < 8; i++ {
		if delay.growing(start.Add(time.Duration(i)*time.Second/60), first+uint32(i)*1500) {
			t.Fatal("regular frames, including RTP wrap, should not trigger recovery")
		}
	}
	for i := 8; i < 19; i++ {
		timestamp := first + uint32(i)*1500
		now := start.Add(time.Duration(i)*time.Second/60 + time.Duration(i-7)*40*time.Millisecond)
		got := delay.growing(now, timestamp)
		if got != (i == 15) {
			t.Fatalf("frame %d: recovery=%t", i, got)
		}
		if delay.growing(now.Add(time.Millisecond), timestamp) {
			t.Fatal("another fragment of the same frame must not trigger recovery")
		}
	}
	if delay.growing(start.Add(time.Second), first+90000) || !delay.behind.IsZero() {
		t.Fatal("catch-up must clear the accumulated delay")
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
	err := forwardNativeAVC(&input, sink, &sequence, time.Now(), func() { publishing++ }, func() { ready++ })
	if !errors.Is(err, io.EOF) || publishing != 1 || ready != 1 || len(sink.packets) != 5 {
		t.Fatalf("native access units: %v, callbacks %d/%d, %d packets", err, publishing, ready, len(sink.packets))
	}
	for i, packet := range sink.packets {
		if packet.SequenceNumber != uint16(i+1) || packet.Marker != (i == 2 || i == 4) {
			t.Fatalf("fragment %d has sequence %d and marker %t", i, packet.SequenceNumber, packet.Marker)
		}
	}
	if got := sink.packets[3].Timestamp - sink.packets[2].Timestamp; got != 2999 {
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
	next := &capturePublisher{ctx: context.Background(), out: sink, clock: clock, gate: gate, staged: staged, frameTicks: 1500}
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
	for i, packet := range sink.packets[2:] {
		if packet.Timestamp != 5600 || packet.SequenceNumber != uint16(3+i) {
			t.Fatalf("handoff fragment %d timestamp %d, sequence %d", i, packet.Timestamp, packet.SequenceNumber)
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
