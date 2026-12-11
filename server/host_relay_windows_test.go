package main

import (
	"context"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/pion/turn/v5"
	"github.com/pion/webrtc/v4"
)

func TestHostRelayReservesReceiveBurst(t *testing.T) {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	before, err := hostRelayReceiveBuffer(conn)
	if err != nil {
		t.Fatal(err)
	}
	if err := reserveHostRelayReceiveBurst(conn); err != nil {
		t.Fatal(err)
	}
	after, err := hostRelayReceiveBuffer(conn)
	if err != nil {
		t.Fatal(err)
	}
	if after < max(before, hostRelayReceiveBurst) {
		t.Fatalf("TURN ingress socket has %d bytes, before %d, target %d", after, before, hostRelayReceiveBurst)
	}
}

func TestHostRelayAllocatesWithLocalCredentials(t *testing.T) {
	loopback := netip.MustParseAddr("127.0.0.1")
	public := netip.MustParseAddr("192.0.2.10")
	srv, config, err := listenHostRelay(loopback, public, hostRelayMin, hostRelayMax)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	address := strings.TrimSuffix(strings.TrimPrefix(config.URLs[0], "turn:"), "?transport=udp")
	allocate := func(password string) (net.PacketConn, error) {
		conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.Close() })
		client, err := turn.NewClient(&turn.ClientConfig{TURNServerAddr: address, Username: config.Username, Password: password, Conn: conn})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(client.Close)
		if err := client.Listen(); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		return client.AllocateWithContext(ctx)
	}
	if wrong, err := allocate("incorrect"); err == nil {
		wrong.Close()
		t.Fatal("TURN granted an allocation with the wrong credentials")
	}
	relay, err := allocate(config.Credential.(string))
	if err != nil {
		t.Fatal(err)
	}
	defer relay.Close()
	addr := relay.LocalAddr().(*net.UDPAddr)
	if !addr.IP.Equal(net.IP(public.AsSlice())) || addr.Port < hostRelayMin || addr.Port > hostRelayMax {
		t.Fatalf("unexpected advertised address %s", addr)
	}

	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{
		ICEServers: []webrtc.ICEServer{config}, ICETransportPolicy: webrtc.ICETransportPolicyRelay,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	if _, err = pc.CreateDataChannel("test", nil); err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err = pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-gathered:
	case <-time.After(4 * time.Second):
		t.Fatal("timed out gathering the local TURN relay candidate")
	}
	for line := range strings.Lines(pc.LocalDescription().SDP) {
		if strings.HasPrefix(line, "a=candidate:") && strings.Contains(line, " "+public.String()+" ") &&
			strings.Contains(line, " typ relay ") {
			return
		}
	}
	t.Fatal("the local TURN allocation was missing from the advertised ICE candidates")
}

func TestHostRelayRejectsPrivateAndSpecialUsePeers(t *testing.T) {
	for _, address := range []string{"127.0.0.1", "10.1.2.3", "100.64.1.2", "169.254.1.2", "192.0.2.10", "224.0.0.1", "255.255.255.255", "::1"} {
		if publicRelayIP(netip.MustParseAddr(address)) {
			t.Fatalf("permitted non-public peer %s", address)
		}
	}
	public := netip.MustParseAddr("8.8.8.8")
	if !publicRelayIP(public) {
		t.Fatal("rejected a public IPv4 peer")
	}
	run := &hostRelayRun{public: public}
	relay := hostRelay{run: run, status: hostRelayState{State: "available"}}
	candidate := &webrtc.ICECandidate{Address: public.String(), Port: hostRelayMin, Typ: webrtc.ICECandidateTypeHost}
	if relay.observed(run, candidate) || relay.state().State != "available" {
		t.Fatal("a host candidate should not verify the relay")
	}
	candidate.Typ = webrtc.ICECandidateTypeRelay
	if !relay.observed(run, candidate) || relay.state().State != "verified" {
		t.Fatal("the selected host relay candidate should verify the relay")
	}
	candidate.Port = hostRelayMax + 1
	if relay.observed(run, candidate) {
		t.Fatalf("unrelated relay port %d was matched", candidate.Port)
	}
}
