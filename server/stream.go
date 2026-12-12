package main

import (
	"bufio"
	"context"
	"desklink.local/server/peersecurity"
	"encoding/binary"
	"fmt"
	"io"
	"log"
	"net"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/dtls/v3"
	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/nack"
	"github.com/pion/rtcp"
	"github.com/pion/transport/v5/stdnet"
	"github.com/pion/webrtc/v4"
)

type controls struct {
	sync.Mutex
	pipe             io.Writer
	ctx              context.Context
	allowHostChanges bool
	last             [2]uint32
	lastPointerReset uint32 // Most recent ordered click or release-all.
	closed           bool
	suspended        bool
	activeDisplay    uint64
}

const touchKeepsMousePosition = 0x80

func (c *controls) suspend(on bool) {
	c.Lock()
	defer c.Unlock()
	c.suspended = on
	if on && !c.closed {
		var release [16]byte
		release[0], release[1] = 1, 5
		c.pipe.Write(release[:])
	}
}

func (c *controls) activateDisplay(handle uint64) bool {
	c.Lock()
	defer c.Unlock()
	if c.closed || (!c.suspended && c.activeDisplay == handle) {
		return !c.closed
	}
	var b [16]byte
	b[0], b[1] = 1, 12 // private helper operation, rejected on peer data channels
	binary.LittleEndian.PutUint64(b[8:], handle)
	n, err := c.pipe.Write(b[:])
	c.suspended = err != nil || n != len(b)
	if !c.suspended {
		c.activeDisplay = handle
	}
	return !c.suspended
}

func (c *controls) accept(label string, b []byte) {
	c.Lock()
	defer c.Unlock()
	if c.closed || (c.ctx != nil && c.ctx.Err() != nil) || len(b) != 16 || b[0] != 1 || b[3] != 0 || (c.suspended && b[1] != 5 && b[1] != 10) {
		return
	}
	lane := 0
	op := b[1]
	if (op == 10 || op == 11) && !c.allowHostChanges {
		return
	}
	if label == "motion" {
		lane = 1
		if op != 1 {
			return
		}
	} else if label != "control" || (op != 13 && op != 14 && (op < 2 || op > 11)) {
		return
	}
	seq := binary.LittleEndian.Uint32(b[4:8])
	if seq <= c.last[lane] || (op == 1 && seq <= c.lastPointerReset) {
		return
	}
	c.last[lane] = seq
	if op == 2 || op == 5 || op == 6 || (op == 8 && b[2]&touchKeepsMousePosition == 0) || op == 13 || (op == 4 && b[2] == 1) {
		c.lastPointerReset = seq
	}
	c.pipe.Write(b)
}

var sharedInputKey = sync.OnceValue(func() string { return secret(18) })

type cloudICE struct {
	servers   []webrtc.ICEServer
	exchange  func(context.Context, []webrtc.ICECandidateInit) ([]webrtc.ICECandidateInit, error)
	hostRelay func(*webrtc.ICECandidate) bool
}

// Both sides retain candidates for the session so a lost polling response can be retried.
func exchangeICE(parent context.Context, pc *webrtc.PeerConnection, networks iceHostNetworks, exchange func(context.Context, []webrtc.ICECandidateInit) ([]webrtc.ICECandidateInit, error)) func() {
	ctx, stop := context.WithCancel(parent)
	var mu sync.Mutex
	local := []webrtc.ICECandidateInit{}
	changed := make(chan struct{}, 1)
	pc.OnICECandidate(func(candidate *webrtc.ICECandidate) {
		if candidate == nil {
			return
		}
		mu.Lock()
		defer mu.Unlock()
		if len(local) < 64 {
			wire := candidate.ToJSON()
			wire.Candidate = networks.preferWired(wire.Candidate)
			local = append(local, wire)
			select {
			case changed <- struct{}{}:
			default:
			}
		}
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(300 * time.Millisecond)
		defer ticker.Stop()
		seen := make(map[string]bool)
		for ctx.Err() == nil {
			complete := pc.ICEGatheringState() == webrtc.ICEGatheringStateComplete && pc.ConnectionState() == webrtc.PeerConnectionStateConnected
			mu.Lock()
			batch := append([]webrtc.ICECandidateInit{}, local...)
			mu.Unlock()
			remote, err := exchange(ctx, batch)
			if err == nil {
				for _, c := range remote {
					if len(seen) >= 64 || seen[c.Candidate] {
						continue
					}
					seen[c.Candidate] = true
					_ = pc.AddICECandidate(c)
				}
				if complete {
					return
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-changed:
			case <-ticker.C:
			}
		}
	}()
	return func() { stop(); <-done }
}

func stream(ctx context.Context, cancel context.CancelFunc, req offer, cloud *cloudICE, send func(any) error) error {
	q, err := req.Quality.normalized()
	if err != nil {
		return err
	}
	codec := webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000, SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"}
	if preferred := preferredVideoCodec(req.SDP, hostSupportsAV1, func() bool {
		return *captureMode != "native" && hostSupportsHEVC()
	}); preferred != webrtc.MimeTypeH264 {
		codec = webrtc.RTPCodecCapability{MimeType: preferred, ClockRate: 90000}
	}
	traceCtx, stopTrace := context.WithCancel(ctx)
	defer stopTrace()
	trace := startVideoDiagnostics(traceCtx, *videoDiagnosticsPath, codec.MimeType, q)
	updates := make(chan Quality, 1)
	var playoutMax atomic.Uint32
	playoutMax.Store(6) // Legacy offers configure playout on the data channel.
	setPlayoutLimit(&playoutMax, req.Quality.PlayoutDelayMs)
	var settings webrtc.SettingEngine
	networks := hostICENetworks()
	if trace != nil || videoSendReserve(q.Mbps) > 64*1024 {
		if network, err := stdnet.NewNet(); err == nil {
			settings.SetNet(&videoDiagnosticNet{Net: network, trace: trace, videoMbps: q.Mbps})
		}
	}
	settings.SetDTLSCipherSuites(dtls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256, dtls.TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384)
	settings.SetDTLSReplayProtectionWindow(128)
	settings.SetSRTPReplayProtectionWindow(8192)
	settings.SetSRTCPReplayProtectionWindow(128)
	host, _, _ := net.SplitHostPort(*addr)
	if cloud == nil && net.ParseIP(host).IsLoopback() {
		settings.SetIncludeLoopbackCandidate(true)
		settings.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
		if *usbMediaPort != 0 {
			// The Android emulator and USB devices have separate loopbacks.
			// ADB reverse forwards a fixed TCP port to this session's listener.
			listener, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(*usbMediaPort)))
			if err != nil {
				return fmt.Errorf("open USB media port: %w", err)
			}
			mux := ice.NewTCPMuxDefault(ice.TCPMuxParams{Listener: listener})
			defer mux.Close()
			settings.SetICETCPMux(mux)
			settings.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeTCP4})
		}
	}
	config := webrtc.Configuration{}
	if req.certificate != nil {
		config.Certificates = []webrtc.Certificate{*req.certificate}
	}
	if cloud != nil {
		config.ICEServers = cloud.servers
	}
	media := &webrtc.MediaEngine{}
	if err := media.RegisterDefaultCodecs(); err != nil {
		return err
	}
	if err := media.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: videoPlayoutDelayURI}, webrtc.RTPCodecTypeVideo); err != nil {
		return err
	}
	registry := &interceptor.Registry{}
	var pacingFeedback videoPacingFeedback
	if *videoParity && codec.MimeType == webrtc.MimeTypeAV1 {
		// Only negotiated receivers get a repair SSRC. Keep FEC at the
		// transport boundary so parity covers the actual media headers.
		if err := media.RegisterCodec(webrtc.RTPCodecParameters{
			RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeFlexFEC03, ClockRate: 90000, SDPFmtpLine: "repair-window=10000000"},
			PayloadType:        49,
		}, webrtc.RTPCodecTypeVideo); err != nil {
			return err
		}
		registry.Add(&videoFEC{feedback: &pacingFeedback})
	}
	// Register before the NACK responder so its repair writes pass through it.
	registry.Add(&rtxSendOrder{ctx: traceCtx, trace: trace})
	// Keep high-rate frame bursts available for retransmission over longer RTTs.
	if err := webrtc.RegisterDefaultInterceptorsWithOptions(media, registry,
		webrtc.WithNackResponderOptions(nack.ResponderSize(8192))); err != nil {
		return err
	}
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings), webrtc.WithMediaEngine(media),
		webrtc.WithInterceptorRegistry(registry)).NewPeerConnection(config)
	if err != nil {
		return err
	}
	defer pc.Close()
	transport := pc.SCTP().Transport().ICETransport()
	iceStopped := make(chan struct{})
	stopICEOnCancel := context.AfterFunc(ctx, func() {
		defer close(iceStopped)
		// Release ICE I/O before PC teardown waits for a writer to unbind.
		_ = transport.Stop()
	})
	defer func() {
		if !stopICEOnCancel() {
			<-iceStopped
		}
	}()
	var controlMu sync.Mutex
	var feedback *webrtc.DataChannel
	var touchState string
	var desktopFrame string
	var routeMessage string
	var previousRelayPort uint16
	var reportRoute func(*webrtc.ICECandidatePair)
	if cloud != nil {
		reportRoute = func(pair *webrtc.ICECandidatePair) {
			if pair == nil || pc.ConnectionState() != webrtc.PeerConnectionStateConnected {
				return
			}
			route := "direct"
			if cloud.hostRelay != nil && cloud.hostRelay(pair.Local) {
				route = "host relay"
				if pair.Remote.Typ == webrtc.ICECandidateTypeRelay {
					route = "host and external relay"
				}
			} else if pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay {
				route = "external relay"
			}
			pacingFeedback.relayed.Store(route != "direct")
			if trace != nil {
				trace.packetPath.relay.Store(route == "host relay" || route == "host and external relay")
			}
			localSocketPort := pair.Local.Port
			localSocketAddress := pair.Local.Address
			if pair.Local.Typ != webrtc.ICECandidateTypeRelay && pair.Local.RelatedPort != 0 {
				localSocketPort = pair.Local.RelatedPort
				localSocketAddress = pair.Local.RelatedAddress
			}
			controlMu.Lock()
			defer controlMu.Unlock()
			relayPort := uint16(0)
			if pair.Local.Typ == webrtc.ICECandidateTypeRelay {
				relayPort = pair.Local.Port
			}
			if trace != nil && relayPort != 0 && relayPort != previousRelayPort {
				// The ICE candidate protocol describes the relay-to-peer
				// hop. Read the host-to-relay protocol from ICE stats.
				// Run away from the candidate callback and control lock.
				go func(local *webrtc.ICECandidate) {
					selected, ok := transport.GetSelectedCandidatePairStats()
					if !ok {
						return
					}
					if stats, ok := pc.GetStats()[selected.LocalCandidateID].(webrtc.ICECandidateStats); ok &&
						stats.Port == int32(local.Port) && stats.IP == local.Address {
						trace.write("relay-transport", struct {
							RelayPort, HostSocketPort uint16
							Protocol                  string
						}{local.Port, local.RelatedPort, stats.RelayProtocol})
					}
				}(pair.Local)
			}
			previousRelayPort = relayPort
			if message := "ice-route:" + route; message != routeMessage {
				routeMessage = message
				if feedback != nil {
					_ = feedback.SendText(message)
				}
			}
			trace.write("route", struct {
				Local, Remote, Type, LocalCandidate, RemoteCandidate string
				LocalSocketPort                                      uint16
				LocalAdapter                                         string `json:",omitempty"`
			}{
				pair.Local.Protocol.String(), pair.Remote.Protocol.String(), route,
				pair.Local.Typ.String(), pair.Remote.Typ.String(), localSocketPort,
				networks.adapter(localSocketAddress),
			})
			log.Printf("video ICE route: %s (%s/%s)", route, pair.Local.Protocol, pair.Remote.Protocol)
		}
		transport.OnSelectedCandidatePairChange(reportRoute)
	}
	var sound *webrtc.TrackLocalStaticSample
	if strings.Contains(req.SDP.SDP, "\nm=audio ") {
		sound, err = webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "audio", "desklink")
		if err != nil {
			return err
		}
		audioSender, err := pc.AddTrack(sound)
		if err != nil {
			return err
		}
		go func() {
			buf := make([]byte, 1500)
			for {
				if _, _, e := audioSender.Read(buf); e != nil {
					return
				}
			}
		}()
	}
	track, err := webrtc.NewTrackLocalStaticRTP(codec, "desktop", "desklink")
	if err != nil {
		return err
	}
	sender, err := pc.AddTrack(track)
	if err != nil {
		return err
	}
	keyframes := make(chan struct{}, 1)
	primarySSRC := uint32(sender.GetParameters().Encodings[0].SSRC)
	go func() {
		for {
			feedback, _, err := sender.ReadRTCP()
			if err != nil {
				return
			}
			for _, packet := range feedback {
				switch packet := packet.(type) {
				case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
					if trace != nil {
						trace.pli.Add(1)
					}
					select {
					case keyframes <- struct{}{}:
					default:
					}
				case *rtcp.TransportLayerNack:
					if packet.MediaSSRC == primarySSRC {
						pacingFeedback.observe(time.Now(), true)
					}
					if trace != nil {
						trace.nack.Add(1)
					}
				case *rtcp.ReceiverReport:
					for _, report := range packet.Reports {
						if report.SSRC != primarySSRC {
							continue
						}
						pacingFeedback.receiverReport(time.Now(), report.FractionLost)
						if trace != nil {
							trace.reports.Add(1)
							trace.highestSeq.Store(report.LastSequenceNumber)
							trace.jitter.Store(report.Jitter)
							trace.packetLoss.Store(report.TotalLost)
						}
					}
				}
			}
		}
	}()
	var helperArgs []string
	if !req.ViewOnly {
		helperArgs = []string{"--shared-input", sharedInputKey()}
	}
	helper := exec.Command(*input, helperArgs...)
	helper.SysProcAttr = streamingProcessAttrs()
	pipe, err := helper.StdinPipe()
	if err != nil {
		return err
	}
	inputStatus, err := helper.StdoutPipe()
	if err != nil {
		return err
	}
	if err = helper.Start(); err != nil {
		return err
	}
	configureStreamingChild(helper.Process.Pid)
	done := make(chan error, 1)
	go func() {
		err := helper.Wait()
		if ctx.Err() == nil {
			log.Printf("input helper exited during session: %v", err)
		}
		done <- err
		cancel()
	}()
	access := requestedAccess(ctx)
	if req.ViewOnly {
		access = sessionAccess{}
	}
	c := controls{pipe: pipe, ctx: ctx, suspended: true, allowHostChanges: access.HostChanges}
	touchIndependent := false
	sendInputStatus := func(state string) {
		controlMu.Lock()
		defer controlMu.Unlock()
		if strings.HasPrefix(state, "input-desktop-frame:") {
			desktopFrame = state
			return
		} else if state == "input-desktop-pending" || state == "input-desktop-blocked" {
			desktopFrame = ""
		}
		switch state {
		case "touch-ready", "touch-injected", "touch-error":
			touchState = state
		case "touch-independent":
			touchIndependent = true
		}
		if feedback != nil {
			if state == "input-desktop-ready" && desktopFrame != "" {
				_ = feedback.SendText(desktopFrame)
			}
			_ = feedback.SendText(state)
		}
	}
	displays := &sessionDisplays{
		controls: &c, changed: make(chan struct{}, 1), sendStatus: sendInputStatus,
	}
	if !req.ViewOnly && !req.SharedInput {
		displays.uacExe = uacServiceImage()
	}
	go func() {
		scan := bufio.NewScanner(inputStatus)
		for scan.Scan() {
			state := scan.Text()
			switch state {
			case "display-invalid":
				if ctx.Err() != nil {
					continue
				}
				displays.recoverOutput(ctx)
			case "input-desktop-blocked", "input-desktop-ready":
				displays.setInputDesktopBlocked(state == "input-desktop-blocked")
				continue
			case "touch-ready", "touch-injected", "touch-error", "touch-independent",
				"pen-injected", "pen-error", "display-ready", "mouse-error", "input-elevation-required",
				"ime-korean", "ime-english", "ime-toggled", "ime-error", "ime-layout-error":
			default:
				continue
			}
			sendInputStatus(state)
		}
	}()
	defer func() { c.Lock(); c.closed = true; pipe.Close(); c.Unlock(); <-done }()
	toolCtx, stopTools := context.WithCancel(ctx)
	var helperMu sync.Mutex
	var toolsDone, audioDone <-chan struct{}
	defer func() {
		cancel()
		helperMu.Lock()
		stopTools()
		tools, audio := toolsDone, audioDone
		helperMu.Unlock()
		_ = pc.Close()
		if tools != nil {
			<-tools
		}
		if audio != nil {
			<-audio
		}
	}()
	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		label := dc.Label()
		if label == "session-tools" {
			helperMu.Lock()
			if toolCtx.Err() == nil && toolsDone == nil {
				toolsDone = toolsChannel(toolCtx, dc, displays, access, req.ViewOnly)
				helperMu.Unlock()
			} else {
				helperMu.Unlock()
				dc.Close()
			}
			return
		}
		if label == "sound" && sound != nil {
			helperMu.Lock()
			if toolCtx.Err() == nil && audioDone == nil {
				audioDone = audioChannel(toolCtx, dc, sound)
				helperMu.Unlock()
			} else {
				helperMu.Unlock()
				dc.Close()
			}
			return
		}
		if label == "quality" {
			qualityChannel(traceCtx, dc, q, updates, keyframes, &playoutMax, trace, req.deviceTest, transport)
			return
		}
		if label != "control" && label != "motion" {
			dc.Close()
			return
		}
		if label == "control" {
			// The reliable lane owns key/button releases and the session.
			// A replacement motion lane shares the existing sequence fences.
			dc.OnClose(cancel)
			dc.OnOpen(func() {
				controlMu.Lock()
				defer controlMu.Unlock()
				feedback = dc
				if touchIndependent {
					_ = dc.SendText("touch-independent")
				}
				if touchState != "" {
					_ = dc.SendText(touchState)
				}
				if trace != nil {
					_ = dc.SendText("video-diagnostics")
					_ = dc.SendText("video-diagnostics-v2")
				}
				if routeMessage != "" {
					_ = dc.SendText(routeMessage)
				}
				if state := displays.desktopInputState(); state != desktopInputReady {
					_ = dc.SendText(state.status())
				} else if desktopFrame != "" {
					_ = dc.SendText(desktopFrame)
					_ = dc.SendText(desktopInputReady.status())
				}
			})
		}
		dc.OnMessage(func(m webrtc.DataChannelMessage) {
			if label == "control" && m.IsString {
				switch string(m.Data) {
				case "end-session":
					cancel()
				case "pointer-relative", "pointer-absolute":
					if !req.ViewOnly && !req.SharedInput {
						displays.setRelativePointer(string(m.Data) == "pointer-relative")
					}
				}
				return
			}
			if !req.ViewOnly && !m.IsString {
				if displays.desktopInputState() != desktopInputReady {
					return
				}
				if route := displays.uac.Load(); route != nil {
					if label == "control" && ctx.Err() == nil {
						route.accept(m.Data)
					}
				} else {
					c.accept(label, m.Data)
				}
			}
		})
	})
	ready := make(chan struct{})
	var once sync.Once
	pc.OnConnectionStateChange(func(s webrtc.PeerConnectionState) {
		trace.write("connection", s.String())
		switch s {
		case webrtc.PeerConnectionStateConnected:
			if reportRoute != nil {
				pair, _ := transport.GetSelectedCandidatePair()
				reportRoute(pair)
			}
			once.Do(func() {
				if req.onConnected != nil {
					req.onConnected()
				}
				close(ready)
			})
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			cancel()
		}
	})
	if err = pc.SetRemoteDescription(req.SDP); err != nil {
		return err
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		return err
	}
	gather := webrtc.GatheringCompletePromise(pc)
	trickle := cloud != nil && cloud.exchange != nil
	if trickle {
		stopExchange := exchangeICE(ctx, pc, networks, cloud.exchange)
		defer stopExchange()
	}
	if err = pc.SetLocalDescription(answer); err != nil {
		return err
	}
	if !trickle {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(12 * time.Second): // Advertise candidates gathered so far.
		case <-gather:
		}
	}
	wire := networks.preferWiredSDP(pc.LocalDescription().SDP)
	if !req.keyless {
		wire, _, err = req.pair.Seal(peersecurity.Description{SDP: wire}, req.answerContext)
		if err != nil {
			return err
		}
	}
	if err = send(map[string]any{"answer": webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: wire}}); err != nil {
		return err
	}
	var playoutExtension uint8
	for _, ext := range sender.GetParameters().HeaderExtensions {
		if ext.URI == videoPlayoutDelayURI && ext.ID > 0 && ext.ID <= 14 {
			playoutExtension = uint8(ext.ID)
			break
		}
	}
	return sendVideo(ctx, cancel, track, displays, q, updates, ready, keyframes, cloud != nil, codec.MimeType, playoutExtension, &playoutMax, &pacingFeedback, trace)
}
func captureCommand(ctx context.Context, cmd *exec.Cmd, q Quality, keyframes <-chan struct{}, read func(io.Reader) error) error {
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	// The encoder's job owns the complete process tree. Let it handle
	// cancellation once instead of racing it against Cmd.Cancel.
	cmd.SysProcAttr = streamingProcessAttrs()
	cmd.Stderr = log.Writer()
	pipe, writer, err := encoderPipe(q)
	if err != nil {
		return err
	}
	defer pipe.Close()
	defer writer.Close()
	cmd.Stdout = writer
	var control io.WriteCloser
	if keyframes != nil {
		control, err = cmd.StdinPipe()
		if err != nil {
			return err
		}
		defer control.Close()
	}
	if err = cmd.Start(); err != nil {
		return err
	}
	// Only the child may keep the write end alive after startup. Otherwise
	// an encoder exit would leave the reader waiting forever for EOF.
	writer.Close()
	configureStreamingChild(cmd.Process.Pid)
	if control != nil {
		go func() {
			for {
				select {
				case <-ctx.Done():
					return
				case <-keyframes:
					if _, err := io.WriteString(control, "I"); err != nil {
						return
					}
				}
			}
		}()
	}
	job, err := ownEncoder(cmd.Process.Pid)
	if err != nil {
		stop()
		_ = cmd.Process.Kill()
		cmd.Wait()
		return err
	}
	// Close the whole process job and its read pipe on cancellation. A child
	// encoder can otherwise keep stdout alive after its launcher has exited.
	encoderStopped := make(chan struct{})
	go func() {
		<-ctx.Done()
		job.Close()
		_ = pipe.Close()
		close(encoderStopped)
	}()
	err = read(pipe)
	stop()
	<-encoderStopped
	if waitErr := cmd.Wait(); waitErr != nil && err == io.EOF {
		return waitErr
	}
	return err
}
