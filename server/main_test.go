package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"desklink.local/server/peersecurity"
	"github.com/gorilla/websocket"
)

func TestInvitationProofBeforeUpgrade(t *testing.T) {
	a := admission{code: "invite", expires: time.Now().Add(time.Minute)}
	server := httptest.NewServer(http.HandlerFunc(a.serve))
	defer server.Close()
	dial := func(proof string, want int) *websocket.Conn {
		t.Helper()
		d := websocket.Dialer{Subprotocols: []string{directProtocol, proof}}
		conn, resp, err := d.Dial("ws"+strings.TrimPrefix(server.URL, "http"), http.Header{"Origin": {server.URL}})
		if resp == nil || resp.StatusCode != want || (err == nil) != (want == 101) {
			t.Fatalf("expected HTTP %d, got %v, %v", want, resp, err)
		}
		resp.Body.Close()
		return conn
	}
	for range 16 {
		dial(upgradeProof("invalid"), 403)
	}
	var viewer *websocket.Conn
	for range 4 {
		conn := dial(upgradeProof("invite"), 101)
		viewer = conn
		defer conn.Close()
		if conn.Subprotocol() != directProtocol {
			t.Fatal("unexpected negotiated protocol")
		}
	}
	dial(upgradeProof("invite"), 503)
	a.Lock()
	ok := a.opening == 4 && a.code == "invite" && !a.active
	a.Unlock()
	if !ok {
		t.Fatal("invalid invitation consumed a slot or upgrade bypassed claim")
	}
	req, _ := sealedTestOffer(t, peersecurity.Direct("invite"), "local", time.Now().UnixMilli())
	req.Version = 1
	if err := viewer.WriteJSON(req); err != nil {
		t.Fatal(err)
	}
	viewer.SetReadDeadline(time.Now().Add(2 * time.Second))
	var reply struct{ Pending, Error string }
	if err := viewer.ReadJSON(&reply); err != nil || reply.Pending == "" {
		t.Fatal("valid encrypted offer failed to reach approval", err)
	}
	dial(upgradeProof("invite"), 403)
	a.command("deny " + reply.Pending)
	if err := viewer.ReadJSON(&reply); err != nil || reply.Error == "" {
		t.Fatal("expected operator denial", err)
	}
}

func TestAdmission(t *testing.T) {
	a := admission{code: "secret", expires: time.Now().Add(time.Minute)}
	_, cancel := context.WithCancel(context.Background())
	defer cancel()
	if _, _, ok := a.claim("wrong", cancel); ok {
		t.Fatal("bad code accepted")
	}
	id, d, ok := a.claim("secret", cancel)
	if !ok {
		t.Fatal("valid code refused")
	}
	if _, _, ok = a.claim("secret", cancel); ok {
		t.Fatal("replay accepted")
	}
	a.command("allow wrong")
	select {
	case <-d:
		t.Fatal("wrong approval")
	default:
	}
	a.command("deny " + id)
	if <-d {
		t.Fatal("denial ignored")
	}
	a.clear()
	a.code = "expired"
	a.expires = time.Now().Add(-time.Second)
	if _, _, ok = a.claim("expired", cancel); ok {
		t.Fatal("expired code accepted")
	}
}

func TestSharedControlAdmissionKeepsSurvivingControllers(t *testing.T) {
	first, stopFirst := context.WithCancel(context.Background())
	defer stopFirst()
	second, stopSecond := context.WithCancel(context.Background())
	defer stopSecond()
	a := admission{
		active: true, accountID: "owner", approved: true,
		controllers: map[string]context.CancelFunc{"first": stopFirst, "second": stopSecond},
	}
	a.stop = a.stopPeers
	if !a.shareAllowed("owner") || a.shareAllowed("other") {
		t.Fatal("shared control must stay within the approved account")
	}
	view, stopView := context.WithCancel(context.Background())
	defer stopView()
	a.spectators = map[string]context.CancelFunc{"viewer": stopView}
	if a.shareAllowed("owner") {
		t.Fatal("accepted viewers count toward concurrent session capacity")
	}
	a.leaveController("first")
	if !a.active || second.Err() != nil || !a.shareAllowed("owner") {
		t.Fatal("the surviving controller must remain in the approved session")
	}
	a.command("stop")
	if second.Err() == nil || first.Err() != nil || view.Err() == nil || a.shareAllowed("owner") {
		t.Fatal("host stop must revoke all surviving peers and close admission")
	}
	a.leaveController("second")
	if !a.active {
		t.Fatal("dashboard went idle before spectator teardown")
	}
	a.leaveSpectator("viewer")
	if a.active || a.shareAllowed("owner") {
		t.Fatal("session must end after all peers leave")
	}
}

func TestLastControllerRevokesSpectatorsAndPendingJoin(t *testing.T) {
	for _, pending := range []bool{false, true} {
		view, stopView := context.WithCancel(context.Background())
		join, stopJoin := context.WithCancel(context.Background())
		a := admission{active: true, approved: true, accountID: "owner",
			controllers: map[string]context.CancelFunc{"owner": func() {}},
			spectators:  map[string]context.CancelFunc{"viewer": stopView}}
		if pending {
			a.waiting = "join"
			a.controllers["join"] = stopJoin
		}
		a.leaveController("owner")
		if view.Err() == nil || (pending && join.Err() == nil) || !a.active || a.shareAllowed("owner") {
			t.Fatal("dependent peer survived last approved controller")
		}
		stopView()
		stopJoin()
		a.leaveSpectator("viewer")
		if pending {
			a.leaveController("join")
		}
		if a.active {
			t.Fatal("session did not drain")
		}
	}
}
func TestInputLanes(t *testing.T) {
	var out bytes.Buffer
	c := controls{pipe: &out}
	b := make([]byte, 16)
	b[0] = 1
	b[1] = 1
	binary.LittleEndian.PutUint32(b[4:], 9)
	c.accept("control", b)
	c.accept("motion", b)
	c.accept("motion", b)
	b[1] = 3
	binary.LittleEndian.PutUint32(b[4:], 2)
	c.accept("motion", b)
	c.accept("control", b)
	c.accept("control", b)
	if out.Len() != 32 {
		t.Fatal(out.Len())
	}
	b[1] = 2
	binary.LittleEndian.PutUint32(b[4:], 15)
	c.accept("control", b)
	b[1] = 1
	binary.LittleEndian.PutUint32(b[4:], 14)
	c.accept("motion", b)
	binary.LittleEndian.PutUint32(b[4:], 16)
	c.accept("motion", b)
	if out.Len() != 64 {
		t.Fatal("late motion must not undo the ordered click position")
	}
	b[1], b[2] = 4, 1
	binary.LittleEndian.PutUint32(b[4:], 19)
	c.accept("control", b)
	b[1], b[2] = 1, 0
	binary.LittleEndian.PutUint32(b[4:], 18)
	c.accept("motion", b)
	if out.Len() != 80 {
		t.Fatal("late motion must not undo the ordered wheel position")
	}
	for i, op := range []byte{6, 8, 13} {
		seq := uint32(22 + i*2)
		b[1] = op
		binary.LittleEndian.PutUint32(b[4:], seq)
		c.accept("control", b)
		b[1] = 1
		binary.LittleEndian.PutUint32(b[4:], seq-1)
		c.accept("motion", b)
	}
	if out.Len() != 128 {
		t.Fatal("late mouse coordinates overrode a newer relative move, touch, or pen input")
	}
	b[1], b[2] = 8, touchKeepsMousePosition
	binary.LittleEndian.PutUint32(b[4:], 29)
	c.accept("control", b)
	b[1], b[2] = 1, 0
	binary.LittleEndian.PutUint32(b[4:], 28)
	c.accept("motion", b)
	if out.Len() != 160 {
		t.Fatal("independent touch must not discard pending mouse motion")
	}
}

func TestRestartingVideoOnSameDisplayKeepsInputEnabled(t *testing.T) {
	var output bytes.Buffer
	c := controls{pipe: &output, suspended: true}
	c.activateDisplay(1)
	c.activateDisplay(1)
	packet := [16]byte{1, 8, 0, 0, 1}
	c.accept("control", packet[:])
	if output.Len() != 32 || output.Bytes()[1] != 12 || output.Bytes()[17] != 8 {
		t.Fatal("same-display restart reset input or blocked touch")
	}
	c.suspend(true)
	packet[4]++
	c.accept("control", packet[:])
	if output.Len() != 48 || output.Bytes()[33] != 5 {
		t.Fatal("display switch failed to release and suspend input")
	}
	c.activateDisplay(2)
	c.accept("control", packet[:])
	if output.Len() != 80 || output.Bytes()[49] != 12 || output.Bytes()[65] != 8 {
		t.Fatal("new display did not restore input")
	}
}

func TestSessionPermissionsAndCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var output bytes.Buffer
	receiver := controls{ctx: ctx, pipe: &output}
	packet := [16]byte{1, 11}
	binary.LittleEndian.PutUint32(packet[4:], 1)
	receiver.accept("control", packet[:])
	if output.Len() != 0 || toolAllowed(sessionAccess{}, "copy") || toolAllowed(sessionAccess{}, "privacy") {
		t.Fatal("sensitive controls enabled without host permission")
	}
	receiver.allowHostChanges = true
	receiver.accept("control", packet[:])
	if output.Len() != 16 || !toolAllowed(sessionAccess{Clipboard: true}, "paste") {
		t.Fatal("explicit host access was not applied")
	}
	cancel()
	packet[1] = 3
	binary.LittleEndian.PutUint32(packet[4:], 2)
	receiver.accept("control", packet[:])
	if output.Len() != 16 {
		t.Fatal("input forwarded after session cancellation")
	}
}
func TestOrigin(t *testing.T) {
	r := httptest.NewRequest("GET", "https://host.test/session", nil)
	for origin, want := range map[string]bool{"https://host.test": true, "http://host.test": false, "https://bad.test": false, "": false} {
		r.Header.Set("Origin", origin)
		if sameOrigin(r) != want {
			t.Fatal(origin)
		}
	}
}
