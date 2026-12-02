package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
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
		!strings.Contains(args, ":dup_frames=1 -r 30 -fps_mode cfr") {
		t.Fatal("encoder scale or fixed cadence arguments")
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
			a := &admission{opening: make(chan struct{}, 16), active: active}
			if active {
				a.decision = make(chan bool, 1)
				a.spectators = 1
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
