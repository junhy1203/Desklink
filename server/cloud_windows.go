package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/pion/webrtc/v4"
	"golang.org/x/sys/windows"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unsafe"
)

const cloudOrigin = "https://word.junhyuk.site"
const deskOrigin = "https://desk.junhyuk.site"

// Keep pairing available while a client's resolver still has a negative DNS cache.
func pairingSite(parent context.Context) string {
	ctx, cancel := context.WithTimeout(parent, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, deskOrigin+"/api/desk-auth/session", nil)
	if err == nil {
		res, err := cloudHTTP.Do(req)
		if err == nil {
			defer res.Body.Close()
			var session map[string]json.RawMessage
			if res.StatusCode == http.StatusOK && json.NewDecoder(io.LimitReader(res.Body, 2048)).Decode(&session) == nil && session["user"] != nil {
				return deskOrigin + "/"
			}
		}
	}
	return cloudOrigin + "/desklink/"
}

type account struct {
	Secret, Email, ID string
	Created           int64
	DirectID          string `json:"AccountDirectID,omitempty"`
	DirectOnEnroll    bool   `json:",omitempty"`
}

func (a *account) bindAccount(id, email string) {
	direct := a.ID == "" && a.DirectOnEnroll
	a.ID, a.Email = id, email
	a.DirectOnEnroll = false
	a.DirectID = ""
	if direct {
		a.DirectID = id
	}
}

type profile struct {
	sync.Mutex
	path, token, name string
	elevated          bool
	accounts          []account
	a                 *admission
	ctx               context.Context
	cancel            context.CancelFunc
	workers           map[string]context.CancelFunc
	status            map[string]string
	preferences       hostPreferences
	logs              hostLog
	deviceTest        deviceTestControl
	relay             hostRelay
	relayUsers        int
	updating          bool
	updateStatus      string
}

func protect(b []byte, encrypt bool) ([]byte, error) {
	if len(b) == 0 {
		return nil, errors.New("empty profile")
	}
	in := windows.DataBlob{Size: uint32(len(b)), Data: &b[0]}
	var out windows.DataBlob
	var err error
	if encrypt {
		err = windows.CryptProtectData(&in, nil, nil, 0, nil, 1, &out)
	} else {
		err = windows.CryptUnprotectData(&in, nil, nil, 0, nil, 1, &out)
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(uintptr(unsafe.Pointer(out.Data))))
	return bytes.Clone(unsafe.Slice(out.Data, out.Size)), nil
}
func (p *profile) save() error {
	b, err := json.Marshal(p.accounts)
	if err != nil {
		return err
	}
	b, err = protect(b, true)
	if err != nil {
		return err
	}
	if err = os.WriteFile(p.path+".new", b, 0600); err != nil {
		return err
	}
	return os.Rename(p.path+".new", p.path)
}
func newProfile(a *admission, dir string) (*profile, error) {
	ctx, cancel := context.WithCancel(context.Background())
	name, _ := os.Hostname()
	p := &profile{path: filepath.Join(dir, "accounts.bin"), token: secret(32), name: name, a: a, ctx: ctx, cancel: cancel, workers: map[string]context.CancelFunc{}, status: map[string]string{}}
	p.elevated = windows.GetCurrentProcessToken().IsElevated()
	b, err := os.ReadFile(p.path)
	if err == nil {
		b, err = protect(b, false)
		if err == nil {
			err = json.Unmarshal(b, &p.accounts)
		}
	}
	if err != nil && !os.IsNotExist(err) {
		cancel()
		return nil, err
	}
	if err := p.readPreferences(); err != nil {
		cancel()
		return nil, err
	}
	p.Lock()
	p.setRunning(!p.preferences.Paused, false)
	p.Unlock()
	context.AfterFunc(ctx, p.relay.stop)
	return p, nil
}
func verifier(s string) string { h := sha256.Sum256([]byte(s)); return hex.EncodeToString(h[:]) }

type cloudOffer struct {
	Session    string
	Offer      *offer
	ICEServers []webrtc.ICEServer
}

type reply struct {
	cloudOffer
	ID, Email  string
	LongPoll   bool
	Sessions   []cloudOffer
	Candidates []webrtc.ICECandidateInit
}

var cloudHTTP = &http.Client{Transport: secureCloudTransport(), Timeout: 8 * time.Second, CheckRedirect: func(r *http.Request, v []*http.Request) error { return http.ErrUseLastResponse }}

func secureCloudTransport() *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS13}
	return transport
}

func request(ctx context.Context, key, action string, body any) (reply, int, error) {
	var out reply
	b, err := json.Marshal(body)
	if err != nil {
		return out, 0, err
	}
	r, err := http.NewRequestWithContext(ctx, "POST", cloudOrigin+"/api/desklink/"+action, bytes.NewReader(b))
	if err != nil {
		return out, 0, err
	}
	r.Header.Set("Authorization", "Device "+key)
	r.Header.Set("Content-Type", "application/json")
	res, err := cloudHTTP.Do(r)
	if err != nil {
		return out, 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return out, res.StatusCode, fmt.Errorf("cloud HTTP %d", res.StatusCode)
	}
	err = json.NewDecoder(io.LimitReader(res.Body, 256<<10)).Decode(&out)
	return out, 200, err
}
func (p *profile) start(v account) {
	ctx, cancel := context.WithCancel(p.ctx)
	p.workers[v.Secret] = cancel
	go p.poll(ctx, v)
}
func (p *profile) poll(ctx context.Context, v account) {
	type watching struct {
		end      context.CancelFunc
		done     <-chan struct{}
		viewOnly bool
	}
	active := map[string]watching{}
	defer func() {
		for _, worker := range active {
			worker.end()
		}
	}()
	last := time.Now()
	for ctx.Err() == nil {
		if v.ID == "" && time.Now().Unix()-v.Created > 300 {
			p.Lock()
			p.status[v.Secret] = "등록 만료 · 삭제 후 다시 추가"
			p.Unlock()
			return
		}
		sessions := make([]string, 0, len(active))
		controller := ""
		for id, worker := range active {
			sessions = append(sessions, id)
			if !worker.viewOnly {
				controller = id
			}
		}
		res, status, err := request(ctx, v.Secret, "poll", map[string]any{
			"allowKeyless": true, "sharedInput": v.ID != "",
			"wait": v.ID != "", "multi": v.ID != "", "session": controller, "sessions": sessions,
		})
		p.Lock()
		if ctx.Err() != nil {
			p.Unlock()
			return
		}
		if err != nil {
			p.status[v.Secret] = "서버 연결 대기"
			if status == 404 {
				if v.ID != "" {
					p.status[v.Secret] = "등록 해제됨"
				} else {
					p.status[v.Secret] = "Google 로그인 대기"
				}
			}
			if v.ID == "" && time.Now().Unix()-v.Created > 300 {
				p.status[v.Secret] = "등록 만료 · 삭제 후 다시 추가"
				p.Unlock()
				return
			}
		} else {
			last = time.Now()
			p.status[v.Secret] = "온라인"
			if v.ID != res.ID || v.Email != res.Email {
				v.ID = res.ID
				v.Email = res.Email
				for i, x := range p.accounts {
					if x.Secret == v.Secret {
						p.accounts[i].bindAccount(v.ID, v.Email)
						break
					}
				}
				if err := p.save(); err != nil {
					p.status[v.Secret] = "계정 저장 실패"
				}
			}
		}
		p.Unlock()
		entries := res.Sessions
		if entries == nil && res.Session != "" {
			entries = []cloudOffer{res.cloudOffer}
		}
		if err == nil || status == 404 || time.Since(last) > 20*time.Second {
			keep := make(map[string]bool, len(entries))
			for _, item := range entries {
				keep[item.Session] = true
			}
			for id, worker := range active {
				if !keep[id] {
					worker.end()
				}
			}
			for id, worker := range active {
				if keep[id] {
					continue
				}
				// Release the old controller's input before claiming a replacement.
				select {
				case <-ctx.Done():
					return
				case <-worker.done:
				}
				delete(active, id)
			}
		}
		for _, item := range entries {
			if err != nil || item.Offer == nil || active[item.Session].end != nil {
				continue
			}
			child, finish := context.WithCancel(ctx)
			done := make(chan struct{})
			active[item.Session] = watching{finish, done, item.Offer.ViewOnly}
			item.Offer.iceServers = item.ICEServers
			go func(ac account, sid string, req offer) {
				reason := p.accept(child, ac, sid, req)
				finish()
				close(done)
				// A stale end is scoped to this ID. It must never delay
				// claiming a replacement or end the replacing session.
				cleanup, cancel := context.WithTimeout(context.Background(), 4*time.Second)
				defer cancel()
				request(cleanup, ac.Secret, "end", map[string]string{"session": sid, "reason": reason})
			}(v, item.Session, *item.Offer)
		}
		delay := 2500 * time.Millisecond
		if err == nil && res.LongPoll {
			delay = 100 * time.Millisecond
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
	}
}
func (p *profile) accept(parent context.Context, v account, sid string, req offer) (reason string) {
	// The authenticated relay scopes each pending offer to this registered device and account.
	if req.SDP.Type != webrtc.SDPTypeOffer || !strings.HasPrefix(req.SDP.SDP, "v=0\r\n") {
		return "viewer-key"
	}
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	p.Lock()
	direct := false
	authenticated := false
	for i := range p.accounts {
		linked := &p.accounts[i]
		if linked.Secret != v.Secret || linked.ID == "" || linked.ID != v.ID || linked.Email != v.Email {
			continue
		}
		req.keyless = true
		authenticated = true
		direct = linked.DirectID == linked.ID
		break
	}
	if !authenticated {
		p.Unlock()
		log.Print("연결 요청 거절: 등록 계정을 확인할 수 없음")
		return "viewer-key"
	}
	p.a.Lock()
	p.Unlock()
	if req.ViewOnly {
		if !p.a.shareAllowed(v.ID) || ctx.Err() != nil {
			p.a.Unlock()
			return
		}
		if p.a.spectators == nil {
			p.a.spectators = make(map[string]context.CancelFunc)
		}
		if p.a.spectators[sid] != nil {
			p.a.Unlock()
			return
		}
		p.a.spectators[sid] = cancel
		p.a.Unlock()
		defer p.a.leaveSpectator(sid)
		p.runStream(ctx, cancel, v, sid, req)
		return
	}
	if req.SharedInput {
		if !p.a.shareAllowed(v.ID) || ctx.Err() != nil {
			p.a.Unlock()
			return
		}
		if p.a.controllers[sid] != nil || (!direct && p.a.waiting != "") {
			p.a.Unlock()
			return "approval-busy"
		}
		p.a.controllers[sid] = cancel
	} else {
		if p.a.paused || p.a.active || ctx.Err() != nil {
			p.a.Unlock()
			return
		}
		p.a.active = true
		p.a.viewer = v.Email
		p.a.accountID = v.ID
		p.a.controllers = map[string]context.CancelFunc{sid: cancel}
		p.a.stop = p.a.stopPeers
	}
	var d chan bool
	if !direct {
		p.a.waiting = sid
		d = make(chan bool, 1)
		p.a.id = secret(6)
		p.a.decision = d
	}
	p.a.Unlock()
	defer p.a.leaveController(sid)
	if d != nil {
		defer func() {
			p.a.Lock()
			if p.a.decision == d {
				p.a.decision = nil
			}
			p.a.Unlock()
		}()
		select {
		case <-ctx.Done():
			return
		case <-time.After(45 * time.Second):
			return "approval-timeout"
		case yes := <-d:
			if !yes {
				return "denied"
			}
		}
	}
	p.a.Lock()
	if ctx.Err() != nil {
		p.a.Unlock()
		return
	}
	if p.a.waiting == sid {
		p.a.waiting = ""
	}
	p.a.approved = true
	p.a.Unlock()
	p.runStream(ctx, cancel, v, sid, req)
	return
}

func (p *profile) runStream(ctx context.Context, cancel context.CancelFunc, v account, sid string, req offer) {
	if !req.ViewOnly && !req.SharedInput {
		req.deviceTest = &p.deviceTest
	}
	p.Lock()
	ctx = context.WithValue(ctx, sessionAccessKey{}, p.preferences.Access)
	ctx = p.withViewerSettings(ctx, v, req)
	p.Unlock()
	if ctx.Err() != nil {
		return
	}
	log.Printf("원격 연결 승인 (보기 전용: %t)", req.ViewOnly)
	defer log.Printf("원격 연결 종료 (보기 전용: %t)", req.ViewOnly)
	ice := &cloudICE{servers: []webrtc.ICEServer{{URLs: []string{"stun:" + desklinkSTUN}}}}
	if req.Trickle {
		if len(req.iceServers) != 0 {
			ice.servers = req.iceServers
		} else {
			config, _, err := request(ctx, v.Secret, "host-config", map[string]string{"session": sid})
			if err == nil && len(config.ICEServers) != 0 {
				ice.servers = config.ICEServers
			}
		}
		ice.exchange = func(ctx context.Context, candidates []webrtc.ICECandidateInit) ([]webrtc.ICECandidateInit, error) {
			res, _, err := request(ctx, v.Secret, "host-ice", map[string]any{"session": sid, "candidates": candidates})
			return res.Candidates, err
		}
	}
	if relay := p.acquireSessionRelay(); relay != nil {
		defer p.releaseSessionRelay()
		ice.servers = append([]webrtc.ICEServer{relay.config}, ice.servers...)
		ice.hostRelay = func(c *webrtc.ICECandidate) bool { return p.relay.observed(relay, c) }
	}
	if err := stream(ctx, cancel, req, ice, func(msg any) error {
		m := msg.(map[string]any)
		m["session"] = sid
		_, status, err := request(ctx, v.Secret, "answer", m)
		if err == nil || (status >= 400 && status < 500) {
			return err
		}
		// A repeated answer for the same session carries the same SDP.
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(150 * time.Millisecond):
		}
		_, _, err = request(ctx, v.Secret, "answer", m)
		return err
	}); err != nil && !errors.Is(err, context.Canceled) {
		log.Printf("원격 연결 실패: %v", err)
	}
}

// Caller holds p.Lock. Bind the native confirmation to the displayed account,
// even if a poll changes the registration while the dialog is open.
func (p *profile) directTarget(id string) (account, bool) {
	for _, v := range p.accounts {
		if verifier(v.Secret) == id && v.ID != "" && v.Email != "" {
			return v, true
		}
	}
	return account{}, false
}

func (p *profile) confirmManagement(action, id string) (account, bool) {
	var target account
	var prompt string
	switch action {
	case "add":
		prompt = "관리자 호스트에 새 계정을 등록할까요? 자동 연결은 등록 후 별도로 허용해야 합니다."
	case "enable-direct":
		p.Lock()
		v, found := p.directTarget(id)
		p.Unlock()
		if !found {
			return target, false
		}
		target = v
		prompt = v.Email + " 계정이 매번 승인받지 않고 관리자 권한으로 이 PC에 연결하도록 허용할까요?"
	case "allow":
		p.a.Lock()
		valid := p.a.decision != nil && id != "" && p.a.id == id
		viewer := p.a.viewer
		p.a.Unlock()
		if !valid {
			return target, false
		}
		prompt = viewer + "의 관리자 호스트 연결을 승인할까요?\n요청 번호 " + id
	default:
		return target, true
	}
	return target, confirmHostAction("Desklink 관리자 호스트", prompt)
}

func (p *profile) manage(w http.ResponseWriter, r *http.Request) {
	host, _, _ := net.SplitHostPort(r.Host)
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	if !net.ParseIP(host).IsLoopback() || !net.ParseIP(ip).IsLoopback() || r.Method != "POST" || !sameOrigin(r) || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+p.token)) != 1 {
		http.Error(w, "forbidden", 403)
		return
	}
	var in struct {
		Action, ID string
		deviceTestRequest
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048)).Decode(&in) != nil {
		http.Error(w, "invalid", 400)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	switch in.Action {
	case "device-test-status", "device-test-start", "device-test-stop":
		result, err := p.deviceTest.command(in.Action, in.deviceTestRequest)
		if err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		_ = json.NewEncoder(w).Encode(result)
		return
	}
	var target account
	if p.elevated {
		var confirmed bool
		target, confirmed = p.confirmManagement(in.Action, in.ID)
		if !confirmed || r.Context().Err() != nil {
			http.Error(w, "관리자 승인이 취소되었거나 요청이 만료되었습니다.", http.StatusForbidden)
			return
		}
	}
	var site string
	if in.Action == "add" {
		site = pairingSite(r.Context())
	}
	p.Lock()
	defer p.Unlock()
	var result any = map[string]bool{"ok": true}
	switch in.Action {
	case "status":
		rows := []map[string]any{}
		for _, v := range p.accounts {
			rows = append(rows, map[string]any{"id": verifier(v.Secret), "email": v.Email, "status": p.status[v.Secret], "registered": v.ID != "", "direct": v.ID != "" && v.DirectID == v.ID})
		}
		p.a.Lock()
		result = map[string]any{"accounts": rows, "name": p.name, "pending": p.a.decision != nil, "active": p.a.active,
			"request": p.a.id, "viewer": p.a.viewer, "running": !p.a.paused, "startup": startupEnabled(),
			"elevated": windows.GetCurrentProcessToken().IsElevated(),
			"theme":    p.preferences.Theme, "access": p.preferences.Access, "os": windowsVersion(), "version": hostVersion,
			"relayEnabled": p.preferences.Relay, "relay": p.relay.state(),
			"canUpdate": true, "updating": p.updating, "updateStatus": p.updateStatus}
		p.a.Unlock()
	case "update":
		if p.updating {
			http.Error(w, "이미 업데이트를 확인 중입니다.", 409)
			return
		}
		p.updating, p.updateStatus = true, "새 버전을 확인하고 있습니다."
		go p.installUpdate()
	case "host-start", "host-pause", "host-restart":
		prefs := p.preferences
		prefs.Paused = in.Action == "host-pause"
		if err := p.savePreferences(prefs); err != nil {
			http.Error(w, "호스트 설정을 저장할 수 없습니다.", 500)
			return
		}
		p.setRunning(!prefs.Paused, in.Action == "host-restart")
		log.Printf("호스트 상태 변경 (%s)", in.Action)
	case "host-relay", "startup", "power-settings", "theme":
		if code, err := p.changeHostSetting(in.Action, in.ID); err != nil {
			http.Error(w, err.Error(), code)
			return
		}
	case "clipboard-access", "host-change-access":
		if in.ID != "on" && in.ID != "off" {
			http.Error(w, "접근 설정이 올바르지 않습니다.", 400)
			return
		}
		prefs := p.preferences
		if in.Action == "clipboard-access" {
			prefs.Access.Clipboard = in.ID == "on"
		} else {
			prefs.Access.HostChanges = in.ID == "on"
		}
		if err := p.savePreferences(prefs); err != nil {
			http.Error(w, "접근 설정을 저장할 수 없습니다.", 500)
			return
		}
	case "logs":
		result = map[string][]string{"logs": p.logs.snapshot()}
	case "add":
		if p.preferences.Paused {
			http.Error(w, "호스트를 시작한 후 계정을 추가하세요.", 409)
			return
		}
		if len(p.accounts) >= 16 {
			http.Error(w, "최대 16개 계정을 등록할 수 있습니다.", 400)
			return
		}
		v := account{Secret: secret(32), Created: time.Now().Unix(), DirectOnEnroll: !p.elevated}
		p.accounts = append(p.accounts, v)
		if p.save() != nil {
			p.accounts = p.accounts[:len(p.accounts)-1]
			http.Error(w, "계정 저장 실패", 500)
			return
		}
		p.start(v)
		result = map[string]string{"url": site + "#" + url.Values{"link": {verifier(v.Secret)}, "name": {p.name}}.Encode()}
	case "enable-direct", "disable-direct":
		for i := range p.accounts {
			v := &p.accounts[i]
			if verifier(v.Secret) != in.ID || v.ID == "" || v.Email == "" {
				continue
			}
			previous := *v
			if in.Action == "enable-direct" {
				if p.elevated && *v != target {
					http.Error(w, "등록 정보가 변경되었습니다. 다시 확인하세요.", http.StatusConflict)
					return
				}
				v.DirectID = v.ID
			} else {
				v.DirectID = ""
			}
			if err := p.save(); err != nil {
				*v = previous
				http.Error(w, "계정 설정을 저장하지 못했습니다.", 500)
				return
			}
			json.NewEncoder(w).Encode(result)
			return
		}
		http.Error(w, "등록된 계정을 찾을 수 없습니다.", 404)
		return
	case "remove":
		for i, v := range p.accounts {
			if verifier(v.Secret) == in.ID {
				if v.ID != "" {
					_, code, err := request(r.Context(), v.Secret, "unlink", map[string]any{})
					if err != nil && code != 404 {
						http.Error(w, "서버 등록 해제 실패", 502)
						return
					}
				}
				if stop := p.workers[v.Secret]; stop != nil {
					stop()
				}
				delete(p.workers, v.Secret)
				delete(p.status, v.Secret)
				p.accounts = append(p.accounts[:i], p.accounts[i+1:]...)
				if p.save() != nil {
					http.Error(w, "저장 실패", 500)
					return
				}
				break
			}
		}
	case "allow", "deny":
		p.a.command(in.Action + " " + in.ID)
	case "stop":
		p.a.command("stop")
	case "quit":
		p.a.command("stop")
		p.cancel()
	default:
		http.Error(w, "invalid action", 400)
		return
	}
	json.NewEncoder(w).Encode(result)
}
