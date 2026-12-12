package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"desklink.local/server/peersecurity"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
	"golang.org/x/sys/windows"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var ffmpeg = flag.String("ffmpeg", "", "FFmpeg with gfxcapture dup_frames and h264_nvenc (defaults to the pinned build)")
var captureMode = flag.String("capture-backend", "av1-auto", "video capture backend: av1-auto, ffmpeg, auto, or native")
var videoDiagnosticsPath = flag.String("video-diagnostics", "", "write video timing diagnostics to a local file")
var input = flag.String("input", "build/desk-input.exe", "Windows input helper")
var web = flag.String("web", "clients/web/dist", "built web assets")
var addr = flag.String("listen", "127.0.0.1:8180", "HTTP(S) address")
var usbMediaPort = flag.Int("usb-media-port", 0, "optional loopback-only ICE-TCP port for an ADB reverse tunnel")
var desktop = flag.Bool("desktop", false, "open the local host app")
var trayStart = flag.Bool("tray-start", false, "start the Windows host in the notification area")
var updateReady = flag.Bool("update-ready", false, "acknowledge protected startup on the inherited pipe")
var startupMaintenance = flag.String("startup-maintenance", "", "installer startup maintenance")
var cert = flag.String("cert", "", "TLS certificate")
var keyFile = flag.String("key", "", "TLS private key")
var fps = flag.Int("fps", 75, "capture FPS (1..120)")
var videoParity = flag.Bool("experimental-av1-fec", false, "enable AV1 parity for measured paths with spare bandwidth")
var mbps = flag.Int("mbps", 12, "video target Mbit/s (1..500)")
var allowClipboard = flag.Bool("allow-clipboard", false, "allow remote clipboard on locally invited sessions")
var allowHostChanges = flag.Bool("allow-host-changes", false, "allow remote power, privacy and virtual monitor changes on locally invited sessions")

func secret(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

type admission struct {
	sync.Mutex
	code, id     string
	viewer       string
	accountID    string
	approved     bool
	spectators   map[string]context.CancelFunc
	controllers  map[string]context.CancelFunc
	waiting      string
	expires      time.Time
	decision     chan bool
	active       bool
	paused       bool
	stop         context.CancelFunc
	opening      int
	bySource     map[string]int
	localProfile *profile
}

func (a *admission) pair() {
	a.Lock()
	defer a.Unlock()
	if a.active || a.paused {
		fmt.Println("Session already pending or active")
		return
	}
	a.code = secret(18)
	a.expires = time.Now().Add(2 * time.Minute)
	fmt.Println("PAIR", a.code)
}
func (a *admission) claim(code string, cancel context.CancelFunc) (string, chan bool, bool) {
	a.Lock()
	defer a.Unlock()
	if a.paused || a.active || a.code == "" || time.Now().After(a.expires) || subtle.ConstantTimeCompare([]byte(code), []byte(a.code)) != 1 {
		return "", nil, false
	}
	a.code = ""
	a.viewer = "로컬 초대"
	a.id = secret(6)
	a.active = true
	a.decision = make(chan bool, 1)
	a.stop = cancel
	return a.id, a.decision, true
}
func (a *admission) clear() {
	a.Lock()
	defer a.Unlock()
	a.clearLocked()
}
func (a *admission) clearLocked() {
	a.active = false
	a.stop = nil
	a.id = ""
	a.viewer = ""
	a.accountID = ""
	a.approved = false
	a.waiting = ""
	a.decision = nil
}

func (a *admission) shareAllowed(account string) bool {
	return !a.paused && a.approved && a.accountID == account && len(a.controllers)+len(a.spectators) < 3
}

// The admission lock covers registration, revocation and the final teardown.
func (a *admission) stopPeers() {
	a.approved = false
	a.decision = nil
	for _, cancel := range a.controllers {
		cancel()
	}
	for _, cancel := range a.spectators {
		cancel()
	}
}

func (a *admission) leaveSpectator(id string) {
	a.Lock()
	defer a.Unlock()
	delete(a.spectators, id)
	if len(a.spectators) == 0 && len(a.controllers) == 0 {
		a.clearLocked()
	}
}

func (a *admission) leaveController(id string) {
	a.Lock()
	defer a.Unlock()
	delete(a.controllers, id)
	if a.waiting == id {
		a.waiting = ""
	}
	if len(a.controllers) == 0 || (len(a.controllers) == 1 && a.waiting != "") {
		a.stopPeers()
	}
	if len(a.controllers) == 0 && len(a.spectators) == 0 {
		a.clearLocked()
	}
}
func (a *admission) command(s string) {
	if s == "pair" {
		a.pair()
		return
	}
	a.Lock()
	defer a.Unlock()
	if s == "stop" && a.stop != nil {
		a.stop()
		return
	}
	if a.decision != nil && (s == "allow "+a.id || s == "deny "+a.id) {
		a.decision <- strings.HasPrefix(s, "allow ")
		a.decision = nil
	}
}

type offer struct {
	deviceTest    *deviceTestControl
	keyless       bool
	onConnected   func()
	certificate   *webrtc.Certificate
	answerContext string
	pair          peersecurity.Pair
	Quality       initialVideoQuality
	Version       int
	SDP           webrtc.SessionDescription
	Trickle       bool
	ViewOnly      bool
	SharedInput   bool
	iceServers    []webrtc.ICEServer
}

func sameOrigin(r *http.Request) bool {
	o, err := url.Parse(r.Header.Get("Origin"))
	if err != nil {
		return false
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	return o.Scheme == scheme && strings.EqualFold(o.Host, r.Host) && o.User == nil
}

const directProtocol = "desklink.v1"

func upgradeProof(invite string) string {
	sum := sha256.Sum256([]byte("desklink-upgrade-v1\x00" + invite))
	return "proof." + base64.RawURLEncoding.EncodeToString(sum[:])
}

func (a *admission) serve(w http.ResponseWriter, r *http.Request) {
	a.Lock()
	invite := a.code
	available := !a.active && !a.paused && invite != "" && time.Now().Before(a.expires)
	a.Unlock()
	protocols := websocket.Subprotocols(r)
	source, _, err := net.SplitHostPort(r.RemoteAddr)
	if !available || err != nil || !sameOrigin(r) || len(protocols) != 2 || protocols[0] != directProtocol ||
		subtle.ConstantTimeCompare([]byte(protocols[1]), []byte(upgradeProof(invite))) != 1 {
		http.Error(w, "invalid invitation", http.StatusForbidden)
		return
	}
	// Only holders of a valid invitation can reserve a handshake slot.
	// The encrypted offer and single-use claim are still mandatory.
	a.Lock()
	if a.bySource == nil {
		a.bySource = make(map[string]int)
	}
	if a.bySource[source] >= 4 || a.opening >= 16 {
		a.Unlock()
		http.Error(w, "connection busy", http.StatusServiceUnavailable)
		return
	}
	a.bySource[source]++
	a.opening++
	a.Unlock()
	release := func() {
		a.Lock()
		a.bySource[source]--
		if a.bySource[source] == 0 {
			delete(a.bySource, source)
		}
		a.opening--
		a.Unlock()
	}
	up := websocket.Upgrader{CheckOrigin: sameOrigin, Subprotocols: []string{directProtocol}, HandshakeTimeout: 5 * time.Second}
	ws, err := up.Upgrade(w, r, nil)
	if err != nil {
		release()
		return
	}
	defer ws.Close()
	ws.SetReadLimit(128 << 10)
	ws.SetReadDeadline(time.Now().Add(4 * time.Second))
	var req offer
	err = ws.ReadJSON(&req)
	release()
	if err != nil || req.Version != 1 || req.SDP.Type != webrtc.SDPTypeOffer {
		return
	}
	req.ViewOnly = false
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	send := func(v any) error { ws.SetWriteDeadline(time.Now().Add(4 * time.Second)); return ws.WriteJSON(v) }
	if !req.authenticate(peersecurity.Direct(invite), "local") {
		send(map[string]string{"error": "보안 초대 코드가 일치하지 않습니다. 호스트와 뷰어 버전을 확인하세요."})
		return
	}
	id, decision, ok := a.claim(invite, cancel)
	if !ok {
		send(map[string]string{"error": "초대 코드가 만료되었거나 호스트가 사용 중입니다."})
		return
	}
	defer a.clear()
	ws.SetReadDeadline(time.Time{})
	// The WebSocket carries the offer/answer. Once DTLS is connected the
	// peer and its control channel own the session, even if a proxy resets
	// the idle signaling socket. Normal viewer shutdown still cancels it.
	var peerConnected atomic.Bool
	req.onConnected = func() { peerConnected.Store(true) }
	go func() {
		_, _, readErr := ws.ReadMessage()
		if !peerConnected.Load() || readErr == nil ||
			websocket.IsCloseError(readErr, websocket.CloseNormalClosure, websocket.CloseGoingAway, websocket.CloseNoStatusReceived) {
			cancel()
		}
	}()
	fmt.Printf("REQUEST %s from %s · allow %s / deny %s\n", id, r.RemoteAddr, id, id)
	if send(map[string]string{"pending": id}) != nil {
		return
	}
	select {
	case <-ctx.Done():
		return
	case <-time.After(45 * time.Second):
		send(map[string]string{"error": "승인 시간이 지났습니다."})
		return
	case yes := <-decision:
		if !yes {
			send(map[string]string{"error": "호스트가 연결을 거절했습니다."})
			return
		}
	}
	log.Printf("session %s approved", id)
	defer log.Printf("session %s ended", id)
	if p := a.localProfile; p != nil {
		req.deviceTest = &p.deviceTest
		access := requestedAccess(ctx)
		p.Lock()
		access.Clipboard = p.preferences.Access.Clipboard
		p.Unlock()
		ctx = context.WithValue(ctx, sessionAccessKey{}, access)
	}
	if name, err := os.Hostname(); err == nil && name != "" {
		if err := send(map[string]string{"hostName": name}); err != nil {
			return
		}
	}
	if err = stream(ctx, cancel, req, nil, send); err != nil && !errors.Is(err, context.Canceled) {
		log.Println("session:", err)
		send(map[string]string{"error": "호스트 스트림이 종료되었습니다. 호스트 로그를 확인하세요."})
	}
}
func main() {
	if len(os.Args) == 5 && os.Args[1] == "-uac-service" {
		if err := runUACService(os.Args[2:]); err != nil {
			log.Print(err)
		}
		return
	}
	if len(os.Args) == 4 && os.Args[1] == "-uac-worker" {
		if err := runUACWorker(os.Args[2], os.Args[3]); err != nil {
			log.Print(err)
		}
		return
	}
	if len(os.Args) == 5 && os.Args[1] == "-apply-update" {
		pid, err := strconv.ParseUint(os.Args[2], 10, 32)
		if err == nil && pid != 0 {
			err = runHostUpdateWorker(uint32(pid), os.Args[3], os.Args[4])
		}
		if err != nil {
			dialog("Desklink 업데이트를 완료하지 못했습니다.\n" + err.Error())
		}
		return
	}
	flag.Parse()
	var ready *os.File
	if *updateReady {
		if !*trayStart || !windows.GetCurrentProcessToken().IsElevated() {
			log.Fatal("invalid update acknowledgment")
		}
		ready, os.Stdout = os.Stdout, os.Stderr
	}
	switch *captureMode {
	case "av1-auto", "ffmpeg", "auto", "native":
	default:
		log.Fatal("-capture-backend must be av1-auto, auto, native, or ffmpeg")
	}
	if *startupMaintenance != "" {
		if err := maintainStartup(*startupMaintenance); err != nil {
			log.Fatal(err)
		}
		return
	}
	if err := windows.SetPriorityClass(windows.CurrentProcess(), windows.NORMAL_PRIORITY_CLASS); err != nil {
		log.Printf("host CPU priority unavailable: %v", err)
	}
	if err := setStreamingHighQoS(windows.CurrentProcess()); err != nil {
		log.Printf("host HighQoS unavailable: %v", err)
	}
	if *usbMediaPort < 0 || *usbMediaPort > 65535 {
		log.Fatal("invalid USB media port")
	}
	var installDir string
	if *trayStart || (len(os.Args) == 1 && strings.EqualFold(filepath.Base(os.Args[0]), "DesklinkHost.exe")) {
		*desktop = true
		*addr = "127.0.0.1:0"
		exe, err := os.Executable()
		if err != nil {
			log.Fatal(err)
		}
		installDir = filepath.Dir(exe)
		if err := os.Chdir(installDir); err != nil {
			log.Fatal(err)
		}
	}
	var stateDir string
	if *desktop {
		var err error
		stateDir, err = hostStateDirectory(windows.GetCurrentProcessToken().IsElevated())
		if err != nil {
			log.Fatal(err)
		}
		lock, running, err := desktopInstance(stateDir, !*trayStart)
		if err != nil {
			log.Fatal(err)
		}
		if lock != nil {
			defer lock.Close()
		}
		if running {
			return
		}
		if f, err := os.OpenFile(filepath.Join(stateDir, "host-crash.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600); err == nil {
			_ = debug.SetCrashOutput(f, debug.CrashOptions{})
			_ = f.Close()
		}
	}
	if *ffmpeg == "" {
		var path string
		var err error
		if installDir != "" && protectedHostDirectory(installDir) {
			path = filepath.Join(installDir, "ffmpeg.exe")
			err = verifyEncoder(path)
		} else {
			path, err = encoderPath(*desktop && !*trayStart)
		}
		if err != nil {
			if *desktop && !*trayStart {
				dialog(err.Error())
			}
			log.Fatal(err)
		}
		*ffmpeg = path
	}
	host, _, err := net.SplitHostPort(*addr)
	if err != nil {
		log.Fatal(err)
	}
	useTLS := *cert != "" && *keyFile != ""
	if (*cert == "") != (*keyFile == "") || (!useTLS && !net.ParseIP(host).IsLoopback()) {
		log.Fatal("LAN requires -cert and -key; HTTP allowed only on a loopback IP")
	}
	if *fps < 1 || *fps > 120 || *mbps < 1 || *mbps > 500 {
		log.Fatal("fps/mbps out of range")
	}
	if _, err := exec.LookPath(*ffmpeg); err != nil {
		log.Fatal(err)
	}
	p, err := filepath.Abs(*input)
	if err != nil {
		log.Fatal(err)
	}
	*input = p
	for _, path := range []string{p, filepath.Join(*web, "index.html")} {
		if _, err := os.Stat(path); err != nil {
			log.Fatal(err)
		}
	}
	a := &admission{}
	mux := http.NewServeMux()
	mux.HandleFunc("/session", a.serve)
	mux.Handle("/", http.FileServer(http.Dir(*web)))
	srv := http.Server{Addr: *addr, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS13}, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		mux.ServeHTTP(w, r)
	})}
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println("LISTEN", ln.Addr())
	if *desktop {
		if !net.ParseIP(host).IsLoopback() || useTLS {
			log.Fatal("desktop manager requires loopback HTTP")
		}
		managerFile := filepath.Join(stateDir, "manager.bin")
		if *videoDiagnosticsPath == "" {
			*videoDiagnosticsPath = filepath.Join(filepath.Dir(managerFile), "Diagnostics", "video.jsonl")
		}
		p, err := newProfile(a, stateDir)
		if err != nil {
			log.Fatal(err)
		}
		a.localProfile = p
		defer p.cancel()
		log.SetOutput(io.MultiWriter(&p.logs, os.Stderr))
		log.Print("Desklink Windows 호스트 시작")
		b, err := json.Marshal(map[string]string{"Addr": ln.Addr().String(), "Token": p.token})
		if err == nil {
			b, err = protect(b, true)
		}
		if err == nil {
			err = os.WriteFile(managerFile, b, 0600)
		}
		if err != nil {
			log.Fatal(err)
		}
		defer os.Remove(managerFile)
		mux.HandleFunc("/manager", p.manage)
		dashboard := &dashboardProcess{address: ln.Addr().String(), token: p.token, stateDir: stateDir}
		defer dashboard.close()
		go runTray(p, dashboard)
		if !*trayStart {
			if err = dashboard.show(false); err != nil {
				log.Print(err)
				dialog("Desklink 대시보드 파일을 열 수 없습니다. 호스트 ZIP의 모든 파일을 같은 폴더에 풀어 주세요.")
			}
		}
		go func() { <-p.ctx.Done(); srv.Close() }()
	}
	fmt.Println("Commands: pair | allow ID | deny ID | stop | quit")
	if !*desktop {
		a.pair()
		go func() {
			s := bufio.NewScanner(os.Stdin)
			for s.Scan() {
				line := strings.TrimSpace(s.Text())
				if line == "quit" {
					break
				}
				a.command(line)
			}
			a.command("stop")
			srv.Close()
		}()
	}
	if ready != nil {
		ln = &readyListener{Listener: ln, ready: ready}
	}
	if useTLS {
		err = srv.ServeTLS(ln, *cert, *keyFile)
	} else {
		err = srv.Serve(ln)
	}
	if err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
	// A hijacked WebSocket session owns its input helper until all held keys are released.
	for {
		a.Lock()
		busy := a.active
		a.Unlock()
		if !busy {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
}
