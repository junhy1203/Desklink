package main

import (
	"encoding/binary"
	"net"
	"net/netip"
	"time"

	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
	"golang.org/x/sys/windows"
)

// Measure writes on the original candidate socket. ICE still owns the
// connection, and retains its allocation-free netip path.
type videoDiagnosticNet struct {
	*stdnet.Net
	trace     *videoDiagnostics
	videoMbps int
}

// Keep the Windows send buffer large enough for two milliseconds at the
// internet pacer's peak rate, one media burst and one repair batch. Do not
// allocate a frame queue, shrink an existing buffer, or change pacing.
func videoSendReserve(mbps int) int {
	return min(128*1024, mbps*156250*2/1000+recoveryBurstBytes+repairBatchBytes)
}

func (n *videoDiagnosticNet) prepareSocket(socket *net.UDPConn, relay bool) *videoDiagnosticUDP {
	if n.videoMbps > 0 {
		target := videoSendReserve(n.videoMbps)
		if current, err := udpBufferSize(socket, windows.SO_SNDBUF); err == nil && current < target {
			_ = socket.SetWriteBuffer(target) // Retain the OS default on unsupported sockets.
		}
	}
	return &videoDiagnosticUDP{UDPConn: socket, trace: n.trace, relay: relay}
}

// ICE gathers UDP TURN allocations through ListenPacket, not ListenUDP.
func (n *videoDiagnosticNet) ListenPacket(network, address string) (net.PacketConn, error) {
	conn, err := n.Net.ListenPacket(network, address)
	if socket, ok := conn.(*net.UDPConn); ok && err == nil {
		return n.prepareSocket(socket, true), nil
	}
	return conn, err
}

func (n *videoDiagnosticNet) ListenUDP(network string, addr *net.UDPAddr) (transport.UDPConn, error) {
	socket, err := net.ListenUDP(network, addr)
	if err != nil {
		return nil, err
	}
	return n.prepareSocket(socket, false), nil
}

type videoDiagnosticUDP struct {
	*net.UDPConn
	trace *videoDiagnostics
	relay bool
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

func (c *videoDiagnosticUDP) videoHeader(b []byte) []byte {
	if c.trace == nil || c.trace.packetPath == nil {
		return nil
	}
	if c.relay {
		b = relayData(b)
	}
	ssrc := c.trace.packetPath.ssrc.Load()
	if ssrc == 0 || len(b) < 12 || b[0]>>6 != 2 || (b[1] >= 192 && b[1] <= 223) || binary.BigEndian.Uint32(b[8:]) != ssrc {
		return nil
	}
	return b[:12]
}

func (c *videoDiagnosticUDP) WriteToAddrPort(b []byte, addr netip.AddrPort) (int, error) {
	header := c.videoHeader(b)
	if header == nil {
		return c.UDPConn.WriteToUDPAddrPort(b, addr)
	}
	started := time.Now()
	n, err := c.UDPConn.WriteToUDPAddrPort(b, addr)
	c.trace.recordUDPWrite(started, time.Since(started), binary.BigEndian.Uint16(header[2:]), binary.BigEndian.Uint32(header[4:]))
	return n, err
}
