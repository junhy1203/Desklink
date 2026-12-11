package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"desklink.local/server/peersecurity"
	"github.com/pion/webrtc/v4"
)

func TestAccountOfferRequiresRegisteredAccountAndDefaultWindowsApproval(t *testing.T) {
	ac := account{Secret: "test-only", Email: "test@example.invalid", ID: "device"}
	req := offer{SDP: webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: "v=0\r\n"}}
	p := profile{a: new(admission), accounts: []account{ac}}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	wrong := ac
	wrong.ID = "other-device"
	if reason := p.accept(ctx, wrong, "unregistered", req); reason != "viewer-key" {
		t.Fatalf("unregistered account returned %q", reason)
	}
	legacy, _ := sealedTestOffer(t, newTestPair(t), ac.ID, time.Now().UnixMilli())
	if reason := p.accept(ctx, ac, "legacy", legacy); reason != "viewer-key" {
		t.Fatalf("legacy offer returned %q", reason)
	}
	done := make(chan string, 1)
	go func() { done <- p.accept(ctx, ac, "operator-approval", req) }()
	for {
		p.a.Lock()
		id, pending := p.a.id, p.a.decision != nil
		p.a.Unlock()
		if pending {
			p.a.command("deny " + id)
			if reason := <-done; reason != "denied" {
				t.Fatalf("Windows rejected the request, but host reported %q", reason)
			}
			return
		}
		select {
		case reason := <-done:
			t.Fatalf("account offer finished without Windows approval: %q", reason)
		case <-ctx.Done():
			t.Fatal("account offer did not reach Windows approval")
		case <-time.After(time.Millisecond):
		}
	}
}

func TestAuthenticatedOfferRejectsUnsignedAndMismatchedContext(t *testing.T) {
	pair := newTestPair(t)
	wrongKey := pair
	wrongKey.Key = newTestPair(t).Key
	const device = "test-device"
	now := time.Now()
	for _, tc := range []struct {
		name, role, device string
		view               bool
		pair               peersecurity.Pair
		when               time.Time
	}{
		{name: "unsigned"},
		{name: "swapped role", role: "answer", device: device, pair: pair, when: now},
		{name: "wrong device", role: "offer", device: "other-device", pair: pair, when: now},
		{name: "swapped mode", role: "offer", device: device, view: true, pair: pair, when: now},
		{name: "wrong key with matching pin", role: "offer", device: device, pair: wrongKey, when: now},
		{name: "stale timestamp", role: "offer", device: device, pair: pair, when: now.Add(-6 * time.Minute)},
		{name: "future timestamp", role: "offer", device: device, pair: pair, when: now.Add(6 * time.Minute)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := offer{SDP: webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: "v=0\r\n"}}
			if tc.role != "" {
				wire, _, err := tc.pair.Seal(peersecurity.Description{SDP: req.SDP.SDP, Time: tc.when.UnixMilli()}, peersecurity.Context(tc.role, tc.device, tc.view, tc.pair.Pin, ""))
				if err != nil {
					t.Fatal(err)
				}
				req.SDP.SDP = wire
			}
			if req.authenticate(pair, device) {
				t.Fatal("invalid offer was authenticated")
			}
		})
	}
}

func TestAccountProfileMigratesWithoutGrantingApprovalBypass(t *testing.T) {
	var legacy account
	if err := json.Unmarshal([]byte("{\"Secret\":\"test-only\",\"Email\":\"test@example.invalid\",\"ID\":\"device\",\"DirectID\":\"device\",\"AllowKeyless\":true,\"Viewers\":[{\"Key\":\"retired-key\"}]}"), &legacy); err != nil {
		t.Fatal(err)
	}
	if legacy.ID != "device" || legacy.Secret != "test-only" || legacy.Email != "test@example.invalid" || legacy.DirectID != "" {
		t.Fatalf("registration or approval policy changed: %+v", legacy)
	}
	enrolled := account{DirectOnEnroll: true}
	enrolled.bindAccount("new-device", "new@example.invalid")
	if enrolled.DirectID != enrolled.ID || enrolled.DirectOnEnroll {
		t.Fatal("new enrollment did not establish account-only access")
	}
	path := filepath.Join(t.TempDir(), "accounts.bin")
	p := profile{path: path, accounts: []account{legacy, enrolled}}
	if err := p.save(); err != nil {
		t.Fatal(err)
	}
	protected, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	plain, err := protect(protected, false)
	if err != nil {
		t.Fatal(err)
	}
	var saved []account
	if err := json.Unmarshal(plain, &saved); err != nil {
		t.Fatal(err)
	}
	if len(saved) != 2 || saved[0] != legacy || saved[1] != enrolled || strings.Contains(string(plain), "retired-key") {
		t.Fatal("protected profile did not preserve the account-only settings")
	}
	enrolled.bindAccount("different-device", "different@example.invalid")
	if enrolled.DirectID != "" {
		t.Fatal("replacement account inherited approval bypass")
	}
}

func TestAuthenticatedAnswerIsBoundToItsOffer(t *testing.T) {
	const device = "test-device"
	pair := newTestPair(t)
	now := time.Now().UnixMilli()
	first, nonce := sealedTestOffer(t, pair, device, now)
	second, _ := sealedTestOffer(t, pair, device, now+1)
	if !first.authenticate(pair, device) || !second.authenticate(pair, device) {
		t.Fatal("fixture offers failed authentication")
	}
	const sdp = "v=0\r\n"
	wire, _, err := first.pair.Seal(peersecurity.Description{SDP: sdp}, first.answerContext)
	if err != nil {
		t.Fatal(err)
	}
	opened, _, err := pair.Open(wire, peersecurity.Context("answer", device, false, pair.Pin, nonce))
	if err != nil || opened.SDP != sdp {
		t.Fatalf("the originating offer could not read the answer: %v", err)
	}
	if _, _, err := pair.Open(wire, second.answerContext); err == nil {
		t.Fatal("an answer for a different offer was accepted")
	}
}

func newTestPair(t *testing.T) peersecurity.Pair {
	t.Helper()
	pair, err := peersecurity.NewPair()
	if err != nil {
		t.Fatal(err)
	}
	return pair
}

func sealedTestOffer(t *testing.T, pair peersecurity.Pair, device string, when int64) (offer, string) {
	t.Helper()
	wire, nonce, err := pair.Seal(peersecurity.Description{SDP: "v=0\r\n", Time: when}, peersecurity.Context("offer", device, false, pair.Pin, ""))
	if err != nil {
		t.Fatal(err)
	}
	return offer{SDP: webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: wire}}, nonce
}
