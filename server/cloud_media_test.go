package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

type testTransport func(*http.Request) (*http.Response, error)

func (f testTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Opt-in hardware test. The HTTPS signaling boundary is isolated; capture and encrypted media are real.
func TestApprovedCloudMedia(t *testing.T) {
	if os.Getenv("DESK_CLOUD_MEDIA") != "1" {
		t.Skip("requires interactive Windows desktop and NVENC")
	}
	t.Run("complete-ice", func(t *testing.T) { approvedCloudMedia(t, false, false) })
	t.Run("trickle", func(t *testing.T) { approvedCloudMedia(t, true, false) })
	t.Run("trusted-account", func(t *testing.T) { approvedCloudMedia(t, true, true) })
	if os.Getenv("DESK_TEST_HEVC") == "1" {
		t.Run("hevc", func(t *testing.T) {
			approvedCloudMedia(t, true, false, Quality{Width: 1920, Height: 1080, FPS: 60, Mbps: 9})
		})
		t.Run("hevc-native", func(t *testing.T) { approvedCloudMedia(t, true, false, Quality{FPS: 60, Mbps: 9}) })
		t.Run("hevc-native-quality", func(t *testing.T) { approvedCloudMedia(t, true, false, Quality{FPS: 60, Mbps: 12, Preset: 3}) })
	}
}

func approvedCloudMedia(t *testing.T, trickle, direct bool, hevcQuality ...Quality) {
	*ffmpeg = os.Getenv("DESK_FFMPEG")
	*input = os.Getenv("DESK_INPUT")
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	answer := make(chan webrtc.SessionDescription, 1)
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
				t.Error("complete ICE session requested trickle configuration")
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
	transceiver, err := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
	if err != nil {
		t.Fatal(err)
	}
	withHEVC := len(hevcQuality) > 0
	if withHEVC {
		if !hostSupportsHEVC() {
			t.Fatal("test GPU and pinned FFmpeg must support HEVC")
		}
		preferred := []webrtc.RTPCodecParameters{{RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH265, ClockRate: 90000}, PayloadType: 116}}
		if err := transceiver.SetCodecPreferences(preferred); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = pc.CreateDataChannel("control", nil); err != nil {
		t.Fatal(err)
	}
	packets := make(chan int, 1)
	frames := 10
	quality := Quality{Width: 960, Height: 540, FPS: 30}
	if withHEVC {
		frames = 60
		quality = hevcQuality[0]
	}
	pc.OnTrack(func(tr *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		if withHEVC && tr.Codec().MimeType != webrtc.MimeTypeH265 {
			t.Error("expected HEVC track, received", tr.Codec().MimeType)
		}
		count := 0
		var first, last uint32
		var videoBytes int
		for {
			pkt, _, e := tr.ReadRTP()
			if e != nil {
				return
			}
			videoBytes += len(pkt.Payload)
			if pkt.Marker {
				if count == 0 {
					first = pkt.Timestamp
				} else if int32(pkt.Timestamp-last) <= 0 {
					t.Error("non-increasing video timestamp")
				}
				last = pkt.Timestamp
				count++
			}
			if count == frames {
				if withHEVC {
					rate := 90000 * float64(count-1) / float64(last-first)
					if rate < 54 || rate > 66 {
						t.Errorf("expected approximately 60 HEVC FPS, got %.1f", rate)
					}
					measuredMbps := float64(videoBytes*8) / 1e6 * rate / float64(count)
					t.Logf("received %d H.265 frames at %.1f RTP FPS, video RTP %.2f Mbps with a %d Mbps target", count, rate, measuredMbps, quality.Mbps)
				}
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
	req := offer{SDP: o, Trickle: trickle, Quality: initialVideoQuality{Quality: quality}}
	p := profile{a: a, accounts: []account{ac}, path: filepath.Join(t.TempDir(), "accounts.bin")}
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		p.accept(ctx, ac, "test-session", req)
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
		if desc.Type != webrtc.SDPTypeAnswer || !strings.Contains(desc.SDP, "a=fingerprint:sha-256 ") {
			t.Fatal("expected a WebRTC answer with a DTLS fingerprint")
		}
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
			t.Logf("received %d completed video RTP frames after host approval", n)
			break media
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	cancel()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("host media did not stop")
	}
}
