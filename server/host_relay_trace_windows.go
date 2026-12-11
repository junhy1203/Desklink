package main

import (
	"encoding/binary"
	"net"

	"github.com/pion/stun/v4"
	"github.com/pion/turn/v5"
)

type relayTraceIngress struct{ net.PacketConn }

func (c relayTraceIngress) ReadFrom(buf []byte) (int, net.Addr, error) {
	n, addr, err := c.PacketConn.ReadFrom(buf)
	if err == nil {
		observeRelayRTP(relayData(buf[:n]), packetRelayRead)
	}
	return n, addr, err
}

type relayTraceAllocator struct{ turn.RelayAddressGenerator }

func (a relayTraceAllocator) AllocatePacketConn(config turn.AllocateListenerConfig) (net.PacketConn, net.Addr, error) {
	conn, addr, err := a.RelayAddressGenerator.AllocatePacketConn(config)
	if err != nil {
		return conn, addr, err
	}
	return relayTraceEgress{conn}, addr, nil
}

type relayTraceEgress struct{ net.PacketConn }

func (c relayTraceEgress) WriteTo(buf []byte, addr net.Addr) (int, error) {
	n, err := c.PacketConn.WriteTo(buf, addr)
	flag := packetRelayFailed
	if n == len(buf) && err == nil {
		flag = packetRelayWritten
	}
	observeRelayRTP(buf, flag)
	return n, err
}

var turnSendIndication = stun.NewType(stun.MethodSend, stun.ClassIndication).Value()

func relayData(buf []byte) []byte {
	if len(buf) < 4 {
		return nil
	}
	kind := binary.BigEndian.Uint16(buf)
	length := int(binary.BigEndian.Uint16(buf[2:]))
	if kind >= 0x4000 && kind <= 0x7fff && length <= len(buf)-4 {
		return buf[4 : 4+length]
	}
	if kind != turnSendIndication || !stun.IsMessage(buf) || length > len(buf)-20 {
		return nil
	}
	// The DATA body is already in the incoming STUN datagram. Inspect it
	// in place so diagnostics do not allocate or copy the video packet.
	for attrs := buf[20 : 20+length]; len(attrs) >= 4; {
		size := int(binary.BigEndian.Uint16(attrs[2:]))
		padded := (size + 3) &^ 3
		if padded > len(attrs)-4 {
			break
		}
		if binary.BigEndian.Uint16(attrs) == uint16(stun.AttrData) {
			return attrs[4 : 4+size]
		}
		attrs = attrs[4+padded:]
	}
	return nil
}

func observeRelayRTP(buf []byte, flag uint64) {
	// RFC 7983 demultiplexing. SRTP leaves SSRC, timestamp and sequence
	// visible. Reject RTCP and consult only an active primary video SSRC.
	if len(buf) < 12 || buf[0]>>6 != 2 || (buf[1] >= 192 && buf[1] <= 223) {
		return
	}
	ssrc := binary.BigEndian.Uint32(buf[8:])
	if path, ok := hostRelayVideoPaths.Load(ssrc); ok {
		path.(*videoPacketPath).relayObservation(binary.BigEndian.Uint16(buf[2:]), binary.BigEndian.Uint32(buf[4:]), flag)
	}
}
