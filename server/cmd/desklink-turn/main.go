package main

import (
	"context"
	"crypto/tls"
	"flag"
	"fmt"
	"log"
	"net"
	"net/netip"
	"os"
	"os/signal"
	"strconv"
	"strings"

	"github.com/pion/turn/v5"
)

var restrictedPeers = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("240.0.0.0/4"),
}

// TURN reads and forwards UDP datagrams in one loop. Leave space for media
// already in flight while that loop is scheduled out briefly.
const turnUDPReceiveBurst = 512 * 1024

func publicPeer(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.Is4() || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return false
	}
	for _, prefix := range restrictedPeers {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

func run(ctx context.Context) error {
	bind := flag.String("bind", "", "server's local IPv4 address")
	public := flag.String("public-ip", "", "public IPv4 address advertised for relay allocations")
	port := flag.Int("port", 3478, "TURN UDP and TCP listening port")
	first := flag.Int("relay-min", 49160, "first UDP relay port")
	last := flag.Int("relay-max", 49223, "last UDP relay port")
	realm := flag.String("realm", "", "TURN DNS hostname")
	secretFile := flag.String("secret-file", "", "protected UTF-8 file containing the Desklink TURN shared secret")
	tlsPort := flag.Int("tls-port", 5349, "TURN-over-TLS listening port")
	cert := flag.String("tls-cert", "", "PEM certificate chain for the TURN DNS hostname")
	key := flag.String("tls-key", "", "PEM private key for the TURN certificate")
	flag.Parse()

	localIP, localErr := netip.ParseAddr(*bind)
	publicIP, publicErr := netip.ParseAddr(*public)
	if localErr != nil || !localIP.Is4() || !localIP.IsGlobalUnicast() || publicErr != nil || !publicPeer(publicIP) {
		return fmt.Errorf("valid local IPv4 and public IPv4 addresses are required")
	}
	if *realm == "" || *port < 1 || *port > 65535 || *first < 1024 || *first > *last || *last > 65535 || (*port >= *first && *port <= *last) {
		return fmt.Errorf("realm, listener port and a separate valid relay port range are required")
	}
	if (*cert == "") != (*key == "") || (*cert != "" && (*tlsPort < 1 || *tlsPort > 65535 || *tlsPort == *port)) {
		return fmt.Errorf("a certificate, private key and a separate TLS port are required together")
	}
	secret := os.Getenv("DESKLINK_TURN_SECRET")
	_ = os.Unsetenv("DESKLINK_TURN_SECRET")
	if *secretFile != "" {
		data, err := os.ReadFile(*secretFile)
		if err != nil {
			return fmt.Errorf("read TURN secret file: %w", err)
		}
		secret = strings.TrimSpace(strings.TrimPrefix(string(data), "\ufeff"))
	}
	if len(secret) < 32 || strings.ContainsAny(secret, "\r\n\x00") {
		return fmt.Errorf("TURN secret must be a single line of at least 32 bytes")
	}
	listen := func(port int) string { return net.JoinHostPort(localIP.String(), strconv.Itoa(port)) }
	udp, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.AddrPortFrom(localIP, uint16(*port))))
	if err != nil {
		return err
	}
	defer udp.Close()
	if err := udp.SetReadBuffer(turnUDPReceiveBurst); err != nil {
		log.Printf("Desklink TURN UDP receive queue: %v", err)
	}
	tcp, err := net.Listen("tcp4", listen(*port))
	if err != nil {
		return err
	}
	defer tcp.Close()
	newRelay := func() *turn.RelayAddressGeneratorPortRange {
		return &turn.RelayAddressGeneratorPortRange{Address: localIP.String(), RelayAddress: net.IP(publicIP.AsSlice()),
			MinPort: uint16(*first), MaxPort: uint16(*last)}
	}
	permit := func(_ net.Addr, peer net.IP) bool {
		ip, ok := netip.AddrFromSlice(peer)
		return ok && publicPeer(ip)
	}
	listeners := []turn.ListenerConfig{{Listener: tcp, RelayAddressGenerator: newRelay(), PermissionHandler: permit}}
	if *cert != "" {
		pair, err := tls.LoadX509KeyPair(*cert, *key)
		if err != nil {
			return err
		}
		tlsTCP, err := tls.Listen("tcp4", listen(*tlsPort), &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair}})
		if err != nil {
			return err
		}
		defer tlsTCP.Close()
		listeners = append(listeners, turn.ListenerConfig{Listener: tlsTCP, RelayAddressGenerator: newRelay(), PermissionHandler: permit})
	}
	s, err := turn.NewServer(turn.ServerConfig{Realm: *realm, AuthHandler: turn.LongTermTURNRESTAuthHandler(secret, nil),
		PacketConnConfigs: []turn.PacketConnConfig{{PacketConn: udp, RelayAddressGenerator: newRelay(), PermissionHandler: permit}}, ListenerConfigs: listeners})
	if err != nil {
		return err
	}
	defer s.Close()
	log.Printf("Desklink TURN listening on %s, relay UDP %d–%d", listen(*port), *first, *last)
	<-ctx.Done()
	return nil
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}
