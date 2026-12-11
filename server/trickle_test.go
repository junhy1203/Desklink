package main

import (
	"context"
	"errors"
	"net"
	"sync"
	"testing"
	"time"

	"github.com/pion/transport/v5/stdnet"
	"github.com/pion/webrtc/v4"
)

// Negotiate without SDP candidates and drop the first nonempty upload response.
func TestTrickleICEConnectsAfterRetry(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	var settings webrtc.SettingEngine
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
	peer := func(settings webrtc.SettingEngine) *webrtc.PeerConnection {
		api := webrtc.NewAPI(webrtc.WithSettingEngine(settings))
		pc, err := api.NewPeerConnection(webrtc.Configuration{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = pc.Close() })
		return pc
	}
	viewer := peer(settings)
	network, err := stdnet.NewNet()
	if err != nil {
		t.Fatal(err)
	}
	settings.SetNet(&videoDiagnosticNet{Net: network, trace: &videoDiagnostics{packetPath: new(videoPacketPath)}})
	host := peer(settings)
	dc, err := viewer.CreateDataChannel("control", nil)
	if err != nil {
		t.Fatal(err)
	}
	connected := make(chan struct{})
	dc.OnOpen(func() { close(connected) })
	var mu sync.Mutex
	var viewerCandidates []webrtc.ICECandidateInit
	viewer.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil {
			mu.Lock()
			viewerCandidates = append(viewerCandidates, c.ToJSON())
			mu.Unlock()
		}
	})
	offer, err := viewer.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err = viewer.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	if err = host.SetRemoteDescription(offer); err != nil {
		t.Fatal(err)
	}
	answer, err := host.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err = viewer.SetRemoteDescription(answer); err != nil {
		t.Fatal(err)
	}
	dropped := false
	delivered := make(chan struct{})
	var deliver sync.Once
	stop := exchangeICE(ctx, host, iceHostNetworks{}, func(ctx context.Context, batch []webrtc.ICECandidateInit) ([]webrtc.ICECandidateInit, error) {
		if len(batch) > 0 && !dropped {
			dropped = true
			return nil, errors.New("transient signaling error")
		}
		if len(batch) > 0 {
			deliver.Do(func() {
				for _, c := range batch {
					if err := viewer.AddICECandidate(c); err != nil {
						t.Error(err)
					}
				}
				close(delivered)
			})
		}
		mu.Lock()
		defer mu.Unlock()
		return append([]webrtc.ICECandidateInit(nil), viewerCandidates...), nil
	})
	defer stop()
	if err = host.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-connected:
	case <-ctx.Done():
		t.Fatal("trickled peers did not open the data channel")
	}
	// A peer-reflexive candidate can open the channel before the upload is retried.
	select {
	case <-delivered:
	case <-ctx.Done():
		t.Fatal("local candidates were not delivered after the lost response")
	}
}
