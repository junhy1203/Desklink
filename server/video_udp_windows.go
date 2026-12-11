package main

import (
	"encoding/binary"
	"net"
	"net/netip"
	"time"

	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
)

// Measure writes on the original candidate socket. ICE still owns the
// connection, and retains its allocation-free netip path.
type videoDiagnosticNet struct {
	*stdnet.Net
	trace *videoDiagnostics
}

func (n *videoDiagnosticNet) ListenUDP(network string, addr *net.UDPAddr) (transport.UDPConn, error) {
	socket, err := net.ListenUDP(network, addr)
	if err != nil {
		return nil, err
	}
	return &videoDiagnosticUDP{UDPConn: socket, trace: n.trace}, nil
}

type videoDiagnosticUDP struct {
	*net.UDPConn
	trace *videoDiagnostics
}

func (c *videoDiagnosticUDP) ReadFromAddrPort(b []byte) (int, netip.AddrPort, error) {
	return c.UDPConn.ReadFromUDPAddrPort(b)
}

func (c *videoDiagnosticUDP) WriteTo(b []byte, addr net.Addr) (int, error) {
	if udp, ok := addr.(*net.UDPAddr); ok && udp != nil {
		return c.WriteToAddrPort(b, udp.AddrPort())
	}
	return c.UDPConn.WriteTo(b, addr)
}

func (c *videoDiagnosticUDP) WriteToAddrPort(b []byte, addr netip.AddrPort) (int, error) {
	ssrc := c.trace.packetPath.ssrc.Load()
	if ssrc == 0 || len(b) < 12 || b[0]>>6 != 2 || binary.BigEndian.Uint32(b[8:]) != ssrc {
		return c.UDPConn.WriteToUDPAddrPort(b, addr)
	}
	started := time.Now()
	n, err := c.UDPConn.WriteToUDPAddrPort(b, addr)
	c.trace.recordUDPWrite(started, time.Since(started), binary.BigEndian.Uint16(b[2:]), binary.BigEndian.Uint32(b[4:]))
	return n, err
}
