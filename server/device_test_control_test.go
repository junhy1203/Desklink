package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestDeviceTestThroughAuthenticatedManagerAndQualityChannel(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	var settings webrtc.SettingEngine
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
	api := webrtc.NewAPI(webrtc.WithSettingEngine(settings))
	newPeer := func() *webrtc.PeerConnection {
		pc, err := api.NewPeerConnection(webrtc.Configuration{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { pc.Close() })
		return pc
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	host, viewer := newPeer(), newPeer()
	p := &profile{token: "local-test-token"}
	trace := &videoDiagnostics{session: "session1", path: filepath.Join(t.TempDir(), "video.jsonl")}
	host.OnDataChannel(func(dc *webrtc.DataChannel) {
		qualityChannel(ctx, dc, Quality{}, make(chan Quality, 1), make(chan struct{}, 1), new(atomic.Uint32), trace, &p.deviceTest, nil)
	})
	dc, err := viewer.CreateDataChannel("quality", nil)
	must(err)
	received := make(chan deviceTestCommand, 2)
	dc.OnMessage(func(msg webrtc.DataChannelMessage) {
		var cmd deviceTestCommand
		if json.Unmarshal(msg.Data, &cmd) == nil {
			received <- cmd
			ack, _ := json.Marshal(map[string]string{"deviceTestAck": cmd.Run})
			_ = dc.SendText(string(ack))
		}
	})
	wait := func(ch <-chan struct{}) {
		t.Helper()
		select {
		case <-ch:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	gather := webrtc.GatheringCompletePromise(viewer)
	sdp, err := viewer.CreateOffer(nil)
	must(err)
	must(viewer.SetLocalDescription(sdp))
	wait(gather)
	must(host.SetRemoteDescription(*viewer.LocalDescription()))
	gather = webrtc.GatheringCompletePromise(host)
	sdp, err = host.CreateAnswer(nil)
	must(err)
	must(host.SetLocalDescription(sdp))
	wait(gather)
	must(viewer.SetRemoteDescription(*host.LocalDescription()))

	call := func(body, auth, origin string, expected int) map[string]any {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080/manager", strings.NewReader(body))
		r.RemoteAddr = "127.0.0.1:30000"
		r.Header.Set("Origin", origin)
		r.Header.Set("Authorization", auth)
		w := httptest.NewRecorder()
		p.manage(w, r)
		if w.Code != expected {
			t.Fatalf("manager HTTP %d, want %d (%s)", w.Code, expected, w.Body.String())
		}
		var result map[string]any
		if expected == 200 {
			must(json.Unmarshal(w.Body.Bytes(), &result))
		}
		return result
	}
	const origin, auth = "http://127.0.0.1:8080", "Bearer local-test-token"
	const status = `{"action":"device-test-status"}`
	call(status, "", origin, 403)
	call(status, auth, "https://example.com", 403)
	awaitStatus := func(accept func(map[string]any) bool) {
		t.Helper()
		for !accept(call(status, auth, origin, 200)) {
			select {
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	awaitStatus(func(r map[string]any) bool { return r["ready"] == true })
	must(dc.SendText(`{"videoStats":{"intervalMs":1000,"packetsDiscarded":2,"keyframesDecoded":1,"bufferFrames":72}}` + strings.Repeat(" ", 512)))
	for trace.viewer.Load() == nil {
		select {
		case <-ctx.Done():
			t.Fatal("extended diagnostics did not arrive")
		case <-time.After(10 * time.Millisecond):
		}
	}
	if sample := trace.viewer.Load(); sample.PacketsDiscarded == nil || *sample.PacketsDiscarded != 2 || sample.receivedAt.IsZero() {
		t.Fatalf("extended diagnostics sample: %+v", sample)
	}
	call(`{"action":"device-test-start","session":"stale","seconds":10}`, auth, origin, 409)
	call(`{"action":"device-test-start","session":"session1","seconds":10,"fps":121}`, auth, origin, 409)
	result := call(`{"action":"device-test-start","session":"session1","seconds":10,"fps":75,"playoutDelayMs":0}`, auth, origin, 200)
	next := func() deviceTestCommand {
		t.Helper()
		select {
		case cmd := <-received:
			return cmd
		case <-ctx.Done():
			t.Fatal(ctx.Err())
			return deviceTestCommand{}
		}
	}
	if cmd := next(); cmd.Run != result["run"] || cmd.FPS == nil || *cmd.FPS != 75 || cmd.PlayoutDelayMs == nil || *cmd.PlayoutDelayMs != 0 {
		t.Fatalf("unexpected viewer command %+v", cmd)
	}
	awaitStatus(func(r map[string]any) bool { return r["ackRoundTripMs"] != nil })
	call(`{"action":"device-test-stop","session":"session1","run":"stale"}`, auth, origin, 409)
	stop, err := json.Marshal(map[string]any{"action": "device-test-stop", "session": "session1", "run": result["run"]})
	must(err)
	call(string(stop), auth, origin, 200)
	if cmd := next(); cmd.Run != result["run"] || cmd.Seconds != 0 {
		t.Fatalf("unexpected stop command %+v", cmd)
	}
	cancel()
	if result := call(status, auth, origin, 200); result["ready"] != false {
		t.Fatal("closed session still available for testing")
	}
}
