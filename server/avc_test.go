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
	next := &capturePublisher{ctx: context.Background(), out: sink, clock: clock, gate: gate, staged: staged}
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
		if packet.Timestamp != 4101 || packet.SequenceNumber != uint16(3+i) {
			t.Fatalf("handoff fragment %d timestamp %d, sequence %d", i, packet.Timestamp, packet.SequenceNumber)
		}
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
