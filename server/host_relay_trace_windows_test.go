package main

import (
	"bytes"
	"encoding/binary"
	"net"
	"testing"
	"time"

	"github.com/pion/stun/v4"
	"github.com/pion/transport/v5/stdnet"
	"golang.org/x/sys/windows"
)

func TestRelayPacketPathMatchesRTPAtEachHop(t *testing.T) {
	const ssrc = 42
	const timestamp = 90000
	path := &videoPacketPath{origin: time.Now()}
	path.ssrc.Store(ssrc)
	path.relay.Store(true)
	hostRelayVideoPaths.Store(uint32(ssrc), path)
	t.Cleanup(func() { hostRelayVideoPaths.CompareAndDelete(uint32(ssrc), path) })

	rtp := make([]byte, 12)
	rtp[0], rtp[1] = 0x80, 45
	binary.BigEndian.PutUint32(rtp[4:], timestamp)
	binary.BigEndian.PutUint32(rtp[8:], ssrc)
	for seq := uint16(1); seq <= 4; seq++ {
		token := path.begin(seq, timestamp)
		path.hostWrite(seq, token, true)
	}

	binary.BigEndian.PutUint16(rtp[2:], 2)
	channel := append([]byte{0x40, 0x00, 0x00, byte(len(rtp))}, rtp...)
	observeRelayRTP(relayData(channel), packetRelayRead)

	binary.BigEndian.PutUint16(rtp[2:], 3)
	indication, err := stun.Build(stun.TransactionID, stun.NewType(stun.MethodSend, stun.ClassIndication),
		stun.RawAttribute{Type: stun.AttrData, Value: rtp})
	if err != nil {
		t.Fatal(err)
	}
	observeRelayRTP(relayData(indication.Raw), packetRelayRead)
	socket := &videoDiagnosticUDP{trace: &videoDiagnostics{packetPath: path}, relay: true}
	if !bytes.Equal(socket.videoHeader(channel), channel[4:]) ||
		!bytes.Equal(socket.videoHeader(indication.Raw), rtp) || socket.videoHeader(channel[:7]) != nil {
		t.Fatal("TURN timing did not identify the encapsulated video header")
	}
	observeRelayRTP(rtp, packetRelayFailed)

	binary.BigEndian.PutUint16(rtp[2:], 4)
	observeRelayRTP(rtp, packetRelayWritten)

	for seq := uint16(1); seq <= 4; seq++ {
		path.nack(seq)
		path.nack(seq)
	}
	sample := path.sample()
	if sample == nil || sample.SSRC != ssrc {
		t.Fatalf("missing relay log: %+v", sample)
	}
	stages := []string{pathRelayIngressUnseen, pathRelayEgressUnseen, pathRelayWriteFailed, pathAfterRelayWrite}
	for index, stage := range stages {
		got := sample.Evidence[stage]
		if got.NACKs != 1 || got.Sequence != uint16(index+1) ||
			got.RTPTimestamp == nil || *got.RTPTimestamp != timestamp {
			t.Errorf("%s: %+v", stage, got)
		}
	}
}

func TestVideoUDPSendReserve(t *testing.T) {
	if videoSendReserve(60) >= 64*1024 || videoSendReserve(500) != 128*1024 {
		t.Fatal("unexpected UDP send reserve bounds")
	}
	network, err := stdnet.NewNet()
	if err != nil {
		t.Fatal(err)
	}
	n := &videoDiagnosticNet{Net: network, videoMbps: 200}
	direct, err := n.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer direct.Close()
	relay, err := n.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer relay.Close()
	for i, socket := range []*videoDiagnosticUDP{direct.(*videoDiagnosticUDP), relay.(*videoDiagnosticUDP)} {
		size, err := udpBufferSize(socket.UDPConn, windows.SO_SNDBUF)
		if err != nil || size < videoSendReserve(n.videoMbps) || socket.relay != (i == 1) {
			t.Fatalf("socket %d: size=%d, relay=%v, error=%v", i, size, socket.relay, err)
		}
		if socket.videoHeader(make([]byte, 12)) != nil {
			t.Fatal("tracing disabled should not parse media")
		}
	}
}
