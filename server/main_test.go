package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"net/http/httptest"
	"testing"
	"time"
)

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
