package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestProtectedAccountsAndManager(t *testing.T) {
	key := secret(32)
	plain := []byte(key)
	sealed, err := protect(plain, true)
	if err != nil || bytes.Contains(sealed, plain) {
		t.Fatal("DPAPI protection failed")
	}
	restored, err := protect(sealed, false)
	if err != nil || !bytes.Equal(restored, plain) {
		t.Fatal("DPAPI round trip failed")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	a := &admission{}
	p := profile{a: a, ctx: ctx, cancel: cancel, name: "test", token: "operator", accounts: []account{{Secret: key, Email: "alice@example.test"}, {Secret: secret(32), Email: "bob@example.test"}}, status: map[string]string{}}
	run := func(origin, auth, action string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "http://127.0.0.1:8180/manager", strings.NewReader(action))
		r.RemoteAddr = "127.0.0.1:55000"
		r.Header.Set("Origin", origin)
		r.Header.Set("Authorization", "Bearer "+auth)
		w := httptest.NewRecorder()
		p.manage(w, r)
		return w
	}
	for _, v := range [][2]string{{"https://elsewhere.invalid", "operator"}, {"http://127.0.0.1:8180", "bad"}} {
		if run(v[0], v[1], "{\"action\":\"status\"}").Code != 403 {
			t.Fatal("manager authorization")
		}
	}
	res := run("http://127.0.0.1:8180", "operator", "{\"action\":\"status\"}")
	if res.Code != 200 || bytes.Contains(res.Body.Bytes(), plain) {
		t.Fatal("manager credentials exposed")
	}
	var data struct{ Accounts []any }
	json.Unmarshal(res.Body.Bytes(), &data)
	if len(data.Accounts) != 2 {
		t.Fatal("missing concurrent account")
	}
	p.path = filepath.Join(t.TempDir(), "accounts.bin")
	p.accounts[0].ID = "alice-pc"
	change := func(action string) int {
		body, _ := json.Marshal(map[string]string{"action": action, "id": verifier(key)})
		return run("http://127.0.0.1:8180", "operator", string(body)).Code
	}
	if change("enable-direct") != 200 || p.accounts[0].DirectID != "alice-pc" || p.accounts[1].DirectID != "" {
		t.Fatal("direct entry did not stay scoped to the selected registration")
	}
	if change("disable-direct") != 200 || p.accounts[0].DirectID != "" {
		t.Fatal("direct entry not revoked")
	}
	d := make(chan bool, 1)
	a.id = "request"
	a.active = true
	a.decision = d
	run("http://127.0.0.1:8180", "operator", "{\"action\":\"allow\",\"id\":\"request\"}")
	select {
	case ok := <-d:
		if !ok {
			t.Fatal("denied")
		}
	default:
		t.Fatal("approval not delivered")
	}
}
func TestInputDesktopResumesOnFreshCapture(t *testing.T) {
	var commands bytes.Buffer
	input := &controls{pipe: &commands, suspended: true}
	displays := &sessionDisplays{controls: input, changed: make(chan struct{}, 1)}
	var states []string
	displays.sendStatus = func(state string) { states = append(states, state) }
	output := monitorOutput{handle: 10}
	displays.activate(0, output, 0, uacSize{})
	displays.setInputDesktopBlocked(true)
	if !input.suspended || displays.desktopInputState() != desktopInputBlocked {
		t.Fatal("input must be suspended when Windows switches desktops")
	}
	displays.activate(0, output, 0, uacSize{})
	if !input.suspended || displays.active != output {
		t.Fatal("video may activate while input stays suspended")
	}
	displays.setInputDesktopBlocked(false)
	displays.setInputDesktopBlocked(false)
	displays.activate(0, output, 0, uacSize{})
	if !input.suspended || displays.revision != 1 || len(displays.changed) != 1 ||
		displays.desktopInputState() != desktopInputBlocked || strings.Join(states, ",") != "input-desktop-blocked" {
		t.Fatal("returning to the input desktop must request one fresh capture and ignore the old encoder")
	}
	displays.activate(1, output, 0, uacSize{})
	if input.suspended || input.activeDisplay != output.handle || displays.desktopInputState() != desktopInputReady ||
		strings.Join(states, ",") != "input-desktop-blocked,input-desktop-frame:normal:0,input-desktop-ready" {
		t.Fatal("input should resume on the same display after the new capture publishes")
	}
}

func TestSharedControlRequiresApprovalWhenDirectIsDisabled(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	registered := account{ID: "owner", Email: "owner@example.test", Secret: "registered"}
	a := &admission{active: true, approved: true, accountID: registered.ID,
		controllers: map[string]context.CancelFunc{"primary": func() {}}}
	p := profile{a: a, accounts: []account{registered}}
	req := offer{SharedInput: true, SDP: webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: "v=0\r\n"}}
	result := make(chan string, 1)
	go func() { result <- p.accept(ctx, registered, "joining", req) }()
	var pending string
	for pending == "" {
		a.Lock()
		if a.decision != nil {
			pending = a.id
		}
		a.Unlock()
		if pending == "" {
			select {
			case <-ctx.Done():
				t.Fatal("shared session bypassed Windows approval")
			case <-time.After(5 * time.Millisecond):
			}
		}
	}
	if reason := p.accept(ctx, registered, "third", req); reason != "approval-busy" {
		t.Fatal("another request must keep the outstanding approval", reason)
	}
	a.command("deny " + pending)
	select {
	case reason := <-result:
		if reason != "denied" || len(a.controllers) != 1 || !a.approved {
			t.Fatal("denying the additional request must leave the primary connection approved", reason)
		}
	case <-ctx.Done():
		t.Fatal("the shared session did not receive the approval decision")
	}
}

func TestMonitorSelectionReportsOnlyTheSelectedCapture(t *testing.T) {
	var commands bytes.Buffer
	input := &controls{pipe: &commands}
	displays := &sessionDisplays{controls: input, changed: make(chan struct{}, 1)}
	ready := displays.request("secondary")
	displays.activate(0, monitorOutput{ID: "primary", handle: 1}, 1890, uacSize{})
	select {
	case <-ready:
		t.Fatal("the previous monitor cannot complete a display switch")
	default:
	}
	displays.activate(1, monitorOutput{ID: "secondary", handle: 2}, 1980, uacSize{})
	select {
	case actual := <-ready:
		if actual != (displayActivation{"secondary", 1980}) || input.activeDisplay != 2 {
			t.Fatal("input must target the same monitor as the published frame", actual, input.activeDisplay)
		}
	default:
		t.Fatal("the selected capture did not complete the switch")
	}
}

func TestCaptureRefresh(t *testing.T) {
	for _, tc := range []struct {
		name             string
		allowed, virtual bool
		hz, fps          int
		request          bool
	}{
		{name: "primary virtual", allowed: true, virtual: true, hz: 60, fps: 85, request: true},
		{name: "view only", virtual: true, hz: 60, fps: 85},
		{name: "physical", allowed: true, hz: 60, fps: 85},
		{name: "unknown refresh", allowed: true, virtual: true, fps: 85},
		{name: "already fast enough", allowed: true, virtual: true, hz: 90, fps: 85},
	} {
		t.Run(tc.name, func(t *testing.T) {
			displays := sessionDisplays{controls: &controls{allowHostChanges: tc.allowed}}
			attempt := captureRefreshAttempt{output: monitorOutput{ID: "output", Primary: true, Virtual: tc.virtual, Refresh: tc.hz}, fps: tc.fps}
			calls := 0
			command := func(_ context.Context, args ...string) ([]byte, error) {
				calls++
				if strings.Join(args, " ") != "--raise-output-refresh output 85" {
					t.Fatalf("unexpected refresh command: %q", args)
				}
				return nil, nil
			}
			if got := displays.tryRaiseCaptureRefresh(t.Context(), attempt, command); got != tc.request {
				t.Fatalf("expected refresh request %v, got %v", tc.request, got)
			}
			if displays.tryRaiseCaptureRefresh(t.Context(), attempt, command) || calls > 1 || (calls == 1) != tc.request {
				t.Fatalf("unexpected number of commands: %d", calls)
			}
		})
	}
}

func TestQualityLimits(t *testing.T) {
	if _, err := (Quality{Mbps: 500}).normalized(); err != nil {
		t.Fatal(err)
	}
	for _, q := range []Quality{{FPS: 121}, {Mbps: 501}, {Width: 800, Height: 0}, {Preset: 4}} {
		if _, e := q.normalized(); e == nil {
			t.Fatal("accepted invalid settings")
		}
	}
	q, e := (Quality{Width: 1280, Height: 720, FPS: 30, Mbps: 8, Preset: 1}).normalized()
	args := strings.Join(q.args(display{1, 2360, 1640}), " ")
	if e != nil || !strings.Contains(args, "width=1036:height=720") ||
		!strings.Contains(args, "max_framerate=30") ||
		!strings.Contains(args, "-filter_complex gfxcapture=") ||
		!strings.Contains(args, ":dup_frames=1[desktop]") ||
		!strings.Contains(args, "[desktop] -map [desktop]") ||
		!strings.Contains(args, " -r 30 -enc_time_base 1:30 -fps_mode cfr") {
		t.Fatal("encoder scale or capture timestamp arguments")
	}
}

func TestSameCaptureOutputIgnoresListMetadata(t *testing.T) {
	active := monitorOutput{ID: "screen1", handle: 5, Width: 1920, Height: 1080, Number: 1, Primary: true}
	moved := active
	moved.Number = 2
	moved.Primary = false
	if !sameCaptureOutput(active, moved) {
		t.Fatal("a monitor that moved in the display list should keep its capture")
	}
	moved.Width = 1280
	if sameCaptureOutput(active, moved) {
		t.Fatal("a new capture size must be read from the monitor")
	}
	moved = active
	moved.handle++
	if sameCaptureOutput(active, moved) {
		t.Fatal("a changed Windows monitor handle must be reopened")
	}
}

func TestManagerCanRequestUpdateWithActiveConnection(t *testing.T) {
	for _, active := range []bool{false, true} {
		name := "idle"
		if active {
			name = "active with observer and pending request"
		}
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			cancel() // Exercise manager admission without network or installed files.
			a := &admission{active: active}
			if active {
				a.decision = make(chan bool, 1)
				a.spectators = map[string]context.CancelFunc{"observer": cancel}
			}
			p := profile{a: a, ctx: ctx, token: "test-operator"}
			run := func() *httptest.ResponseRecorder {
				r := httptest.NewRequest("POST", "http://127.0.0.1:8180/manager", strings.NewReader(`{"action":"update"}`))
				r.RemoteAddr = "127.0.0.1:55000"
				r.Header.Set("Origin", "http://127.0.0.1:8180")
				r.Header.Set("Authorization", "Bearer test-operator")
				w := httptest.NewRecorder()
				p.manage(w, r)
				return w
			}
			p.updating = true
			if res := run(); res.Code != 409 {
				t.Fatalf("duplicate update HTTP %d: %s", res.Code, res.Body)
			}
			p.updating = false
			if res := run(); res.Code != 200 {
				t.Fatalf("update HTTP %d: %s", res.Code, res.Body)
			}
			if a.active != active || a.paused {
				t.Fatal("request must leave the session alone while preparing a verified update")
			}
		})
	}
}
