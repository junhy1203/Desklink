package main

import (
	"context"
	"encoding/json"
	"github.com/pion/webrtc/v4"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

type testTransport func(*http.Request) (*http.Response, error)

func (f testTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Opt-in hardware test. The HTTPS signaling boundary is isolated; capture and encrypted media are real.
func TestApprovedCloudMedia(t *testing.T) {
	if os.Getenv("DESK_CLOUD_MEDIA") != "1" {
		t.Skip("requires interactive Windows desktop and NVENC")
	}
	t.Run("legacy", func(t *testing.T) { approvedCloudMedia(t, false, false) })
	t.Run("trickle", func(t *testing.T) { approvedCloudMedia(t, true, false) })
	t.Run("trusted-account", func(t *testing.T) { approvedCloudMedia(t, true, true) })
}

func approvedCloudMedia(t *testing.T, trickle, direct bool) {
	*ffmpeg = os.Getenv("DESK_FFMPEG")
	*input = os.Getenv("DESK_INPUT")
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	answer := make(chan webrtc.SessionDescription, 1)
	ended := make(chan struct{}, 1)
	var candidateMu sync.Mutex
	var viewerCandidates []webrtc.ICECandidateInit
	hostCandidates := make(chan webrtc.ICECandidateInit, 64)
	seenHost := make(map[string]bool)
	original := cloudHTTP
	defer func() { cloudHTTP = original }()
	cloudHTTP = &http.Client{Transport: testTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != "word.junhyuk.site" || r.Header.Get("Authorization") != "Device test-only" {
			t.Error("unexpected signaling origin/credential")
		}
		switch r.URL.Path {
		case "/api/desklink/host-config":
			if !trickle {
				t.Error("legacy session requested trickle configuration")
			}
		case "/api/desklink/host-ice":
			var b struct {
				Session    string
				Candidates []webrtc.ICECandidateInit
			}
			if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
				return nil, err
			}
			if !trickle || b.Session != "test-session" {
				t.Error("unexpected host candidate exchange")
			}
			for _, c := range b.Candidates {
				if !seenHost[c.Candidate] {
					hostCandidates <- c
					seenHost[c.Candidate] = true
				}
			}
			candidateMu.Lock()
			data, err := json.Marshal(map[string]any{"candidates": viewerCandidates})
			candidateMu.Unlock()
			if err != nil {
				return nil, err
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(data)))}, nil
		case "/api/desklink/answer":
			var b struct {
				Session string
				Answer  webrtc.SessionDescription
			}
			if e := json.NewDecoder(r.Body).Decode(&b); e != nil {
				return nil, e
			}
			if b.Session != "test-session" {
				t.Error("wrong session")
			}
			answer <- b.Answer
		case "/api/desklink/end":
			ended <- struct{}{}
		default:
			t.Error("unexpected signal")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	})}
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()
	if trickle {
		pc.OnICECandidate(func(c *webrtc.ICECandidate) {
			if c != nil {
				candidateMu.Lock()
				viewerCandidates = append(viewerCandidates, c.ToJSON())
				candidateMu.Unlock()
			}
		})
	}
	_, err = pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pc.CreateDataChannel("control", nil); err != nil {
		t.Fatal(err)
	}
	packets := make(chan int, 1)
	pc.OnTrack(func(tr *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		count := 0
		for {
			pkt, _, e := tr.ReadRTP()
			if e != nil {
				return
			}
			if pkt.Marker {
				count++
			}
			if count == 10 {
				packets <- count
				return
			}
		}
	})
	o, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	ready := webrtc.GatheringCompletePromise(pc)
	if err = pc.SetLocalDescription(o); err != nil {
		t.Fatal(err)
	}
	if !trickle {
		select {
		case <-ready:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		o = *pc.LocalDescription()
	}
	a := new(admission)
	ac := account{Email: "test@example.invalid", Secret: "test-only", ID: "test-device"}
	if direct {
		ac.DirectID = ac.ID
	}
	p := profile{a: a, accounts: []account{ac}}
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		p.accept(ctx, ac, "test-session", offer{SDP: o, Trickle: trickle, Quality: Quality{Width: 960, Height: 540, FPS: 30}})
	}()
	defer func() { cancel(); <-finished }()
	for !direct {
		a.Lock()
		id := a.id
		pending := a.decision != nil && a.viewer == "test@example.invalid"
		a.Unlock()
		if pending {
			select {
			case <-answer:
				t.Fatal("SDP answer before local approval")
			default:
			}
			a.command("allow " + id)
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(15 * time.Millisecond):
		}
	}
	select {
	case desc := <-answer:
		if trickle {
			// Only candidates carried by the authenticated session exchange may connect this run.
			lines := strings.Split(desc.SDP, "\r\n")
			kept := lines[:0]
			for _, line := range lines {
				if !strings.HasPrefix(line, "a=candidate:") && line != "a=end-of-candidates" {
					kept = append(kept, line)
				}
			}
			desc.SDP = strings.Join(kept, "\r\n")
		}
		if e := pc.SetRemoteDescription(desc); e != nil {
			t.Fatal(e)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
media:
	for {
		select {
		case c := <-hostCandidates:
			if err := pc.AddICECandidate(c); err != nil {
				t.Fatal(err)
			}
		case n := <-packets:
			t.Logf("received %d completed H.264 RTP frames after host approval", n)
			break media
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	cancel()
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("cloud session did not close")
	}
}
