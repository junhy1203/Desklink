package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"net/netip"
	"sync"
	"time"

	"github.com/pion/stun/v4"
	"github.com/pion/turn/v5"
	"github.com/pion/webrtc/v4"
	"golang.org/x/sys/windows"
)

const (
	desklinkSTUN  = "stun.l.google.com:19302"
	hostRelayMin  = 49240
	hostRelayMax  = 49247
	hostRelayUser = "desklink-host"
	// The TURN loop reads and forwards serially. Budget its shared loopback
	// queue for two maximum-rate media bursts plus RTX and datagram overhead.
	hostRelayReceiveBurst = 512 * 1024
)

type hostRelayState struct {
	State   string `json:"state"`
	Message string `json:"message,omitempty"`
}

type hostRelay struct {
	mu     sync.Mutex
	run    *hostRelayRun
	status hostRelayState
}

type hostRelayRun struct {
	cancel context.CancelFunc
	server *turn.Server
	config webrtc.ICEServer
	public netip.Addr
}

var nonPublicRelayNetworks = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
}

func publicRelayIP(addr netip.Addr) bool {
	addr = addr.Unmap()
	if !addr.Is4() || !addr.IsGlobalUnicast() || addr.IsPrivate() {
		return false
	}
	for _, prefix := range nonPublicRelayNetworks {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

func (r *hostRelay) state() hostRelayState {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.status
}

func (r *hostRelay) candidate() (*hostRelayRun, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.run, r.run != nil && r.run.server != nil
}

func (r *hostRelay) observed(run *hostRelayRun, candidate *webrtc.ICECandidate) bool {
	if run == nil || candidate == nil || candidate.Typ != webrtc.ICECandidateTypeRelay ||
		candidate.Address != run.public.String() || candidate.Port < hostRelayMin || candidate.Port > hostRelayMax {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.run == run {
		r.status = hostRelayState{State: "verified", Message: "원격 기기와 호스트 중계로 연결된 것을 확인했습니다."}
	}
	return true
}

func (r *hostRelay) stop() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.run != nil {
		r.run.cancel()
		if r.run.server != nil {
			_ = r.run.server.Close()
		}
	}
	r.run = nil
	r.status = hostRelayState{}
}

func (r *hostRelay) start(parent context.Context) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.run != nil || parent.Err() != nil {
		return
	}
	ctx, cancel := context.WithTimeout(parent, 6*time.Second)
	run := &hostRelayRun{cancel: cancel}
	r.run = run
	r.status = hostRelayState{State: "checking", Message: "인터넷에서 사용할 UDP 포트를 확인하고 있습니다."}
	go func() {
		defer cancel()
		local, public, err := probeHostRelay(ctx, desklinkSTUN)
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.run != run {
			return
		}
		if err == nil {
			run.public = public
			run.server, run.config, err = listenHostRelay(local, public, hostRelayMin, hostRelayMax)
		}
		if err != nil {
			r.run = nil
			r.status = hostRelayState{State: "failed", Message: "호스트 중계를 시작하지 못했습니다. UDP 포트, 공유기와 Windows 방화벽을 확인한 후 다시 점검하세요."}
			log.Printf("host relay check: %v", err)
			return
		}
		r.status = hostRelayState{State: "available", Message: "공인 IPv4와 UDP 왕복을 확인했습니다. 외부 수신기가 이 경로를 선택하면 실제 접속 여부가 확인됩니다."}
		log.Print("host relay available as an ICE candidate")
	}()
}

func listenHostRelay(local, public netip.Addr, first, last uint16) (*turn.Server, webrtc.ICEServer, error) {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		return nil, webrtc.ICEServer{}, err
	}
	if err := reserveHostRelayReceiveBurst(conn); err != nil {
		log.Printf("host relay loopback receive queue: %v", err)
	}
	password := secret(32)
	const realm = "desklink-host"
	key := turn.GenerateAuthKey(hostRelayUser, realm, password)
	var listener net.PacketConn = conn
	var allocator turn.RelayAddressGenerator = &turn.RelayAddressGeneratorPortRange{
		Address: local.String(), RelayAddress: public.AsSlice(), MinPort: first, MaxPort: last,
	}
	if *videoDiagnosticsPath != "" {
		listener = relayTraceIngress{listener}
		allocator = relayTraceAllocator{allocator}
	}
	server, err := turn.NewServer(turn.ServerConfig{
		Realm: realm,
		AuthHandler: func(req *turn.RequestAttributes) (string, []byte, bool) {
			source, ok := req.SrcAddr.(*net.UDPAddr)
			if !ok || !source.IP.IsLoopback() || req.Username != hostRelayUser || req.Realm != realm {
				return "", nil, false
			}
			return hostRelayUser, key, true
		},
		PacketConnConfigs: []turn.PacketConnConfig{{
			PacketConn:            listener,
			RelayAddressGenerator: allocator,
			PermissionHandler: func(_ net.Addr, peer net.IP) bool {
				addr, ok := netip.AddrFromSlice(peer)
				return ok && publicRelayIP(addr)
			},
		}},
	})
	if err != nil {
		conn.Close()
		return nil, webrtc.ICEServer{}, err
	}
	return server, webrtc.ICEServer{
		URLs:     []string{"turn:" + conn.LocalAddr().String() + "?transport=udp"},
		Username: hostRelayUser, Credential: password,
	}, nil
}

func reserveHostRelayReceiveBurst(conn *net.UDPConn) error {
	current, err := hostRelayReceiveBuffer(conn)
	if err != nil {
		return err
	}
	if current >= hostRelayReceiveBurst {
		return nil
	}
	return conn.SetReadBuffer(hostRelayReceiveBurst)
}

func hostRelayReceiveBuffer(conn *net.UDPConn) (int, error) {
	return udpBufferSize(conn, windows.SO_RCVBUF)
}

func udpBufferSize(conn *net.UDPConn, option int) (int, error) {
	socket, err := conn.SyscallConn()
	if err != nil {
		return 0, err
	}
	var current int
	var optErr error
	if err = socket.Control(func(handle uintptr) {
		current, optErr = windows.GetsockoptInt(windows.Handle(handle), windows.SOL_SOCKET, option)
	}); err != nil {
		return 0, err
	}
	return current, optErr
}

// A STUN echo verifies the advertised source address and UDP return path.
// Only a selected ICE pair can prove unsolicited traffic from a viewer.
func probeHostRelay(ctx context.Context, stunHost string) (local, public netip.Addr, err error) {
	conn, err := (&net.Dialer{}).DialContext(ctx, "udp4", stunHost)
	if err != nil {
		return local, public, err
	}
	local = conn.LocalAddr().(*net.UDPAddr).AddrPort().Addr()
	remote := conn.RemoteAddr().(*net.UDPAddr)
	conn.Close()

	check, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		port int
		addr netip.AddrPort
		err  error
	}
	results := make(chan result, hostRelayMax-hostRelayMin+1)
	for port := hostRelayMin; port <= hostRelayMax; port++ {
		go func(port int) {
			mapped, err := probeRelayPort(check, local, remote, port)
			results <- result{port: port, addr: mapped, err: err}
		}(port)
	}
	for port := hostRelayMin; port <= hostRelayMax; port++ {
		r := <-results
		if r.err != nil {
			return local, public, fmt.Errorf("UDP %d: %w", r.port, r.err)
		}
		if !publicRelayIP(r.addr.Addr()) || int(r.addr.Port()) != r.port ||
			(public.IsValid() && r.addr.Addr() != public) {
			return local, public, fmt.Errorf("UDP %d has no consistent public, port-preserving mapping", r.port)
		}
		public = r.addr.Addr()
	}
	return local, public, nil
}

func probeRelayPort(ctx context.Context, local netip.Addr, remote *net.UDPAddr, port int) (netip.AddrPort, error) {
	conn, err := net.DialUDP("udp4", &net.UDPAddr{IP: local.AsSlice(), Port: port}, remote)
	if err != nil {
		return netip.AddrPort{}, err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	request, err := stun.Build(stun.TransactionID, stun.BindingRequest, stun.Fingerprint)
	if err != nil {
		return netip.AddrPort{}, err
	}
	buf := make([]byte, 1500)
	for range 3 {
		_ = conn.SetDeadline(time.Now().Add(time.Second))
		if _, err = conn.Write(request.Raw); err != nil {
			return netip.AddrPort{}, err
		}
		n, readErr := conn.Read(buf)
		if readErr != nil {
			err = readErr
			continue
		}
		var reply stun.Message
		if stun.Decode(buf[:n], &reply) != nil || reply.TransactionID != request.TransactionID || reply.Type != stun.BindingSuccess {
			err = fmt.Errorf("invalid STUN response")
			continue
		}
		var mapped stun.XORMappedAddress
		if err = mapped.GetFrom(&reply); err != nil {
			continue
		}
		ip, ok := netip.AddrFromSlice(mapped.IP)
		if !ok {
			return netip.AddrPort{}, fmt.Errorf("invalid STUN address")
		}
		return netip.AddrPortFrom(ip.Unmap(), uint16(mapped.Port)), nil
	}
	return netip.AddrPort{}, err
}
