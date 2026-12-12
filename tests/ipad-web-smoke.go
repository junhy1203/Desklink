// This simulator fixture only listens on loopback and sends a generated test image.
package main

import (
	"encoding/base64"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"desklink.local/server/peersecurity"
	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

const greenFrame = "AAAAAWdCwAvaCjbARAAAAwAEAAADAPA8UKqAAAAAAWjOD8gAAAABZYiEOhGKAAIDEcAAQKY4AAg2xHeTk5OTk5OTk5u9ddddddddddddddddddddddddddddddddddddddddddddddddeA=="

func main() {
	if len(os.Args) != 2 {
		log.Fatal("usage: ipad-web-smoke WEB_DIST")
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	log.Print("LISTEN http://", listener.Addr(), "/")
	mux := http.NewServeMux()
	mux.Handle("/", http.FileServer(http.Dir(os.Args[1])))
	mux.HandleFunc("/session", func(w http.ResponseWriter, r *http.Request) {
		if err := serveVideo(w, r); err != nil {
			log.Print(err)
		}
	})
	mux.HandleFunc("POST /verified", func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 100))
		if err != nil || !strings.HasPrefix(string(body), "first frame 160x96 RGB ") {
			http.Error(w, "invalid result", http.StatusBadRequest)
			return
		}
		log.Print(string(body))
		w.WriteHeader(http.StatusNoContent)
	})
	log.Fatal(http.Serve(listener, mux))
}

func serveVideo(w http.ResponseWriter, r *http.Request) error {
	upgrader := websocket.Upgrader{Subprotocols: []string{"desklink.v1"}}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return err
	}
	defer ws.Close()
	var request struct {
		Version int
		SDP     webrtc.SessionDescription
	}
	ws.SetReadDeadline(time.Now().Add(10 * time.Second))
	if err := ws.ReadJSON(&request); err != nil {
		return fmt.Errorf("read viewer offer: %w", err)
	}
	pair := peersecurity.Direct("simulator")
	if request.Version != 1 || request.SDP.Type != webrtc.SDPTypeOffer {
		return ws.WriteJSON(map[string]string{"error": "invalid simulator offer"})
	}
	offer, offerIV, err := pair.Open(request.SDP.SDP, peersecurity.Context("offer", "local", false, pair.Pin, ""))
	if err != nil {
		return ws.WriteJSON(map[string]string{"error": "invalid simulator invite"})
	}
	if err := ws.WriteJSON(map[string]string{"pending": "simulator"}); err != nil {
		return err
	}
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
	peer, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return err
	}
	defer peer.Close()
	peer.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		log.Print("simulator peer connection: ", state)
	})
	peer.OnDataChannel(func(channel *webrtc.DataChannel) {
		channel.OnOpen(func() { log.Print("simulator data channel open: ", channel.Label()) })
	})
	track, err := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeH264, ClockRate: 90000,
		SDPFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
	}, "desktop", "desklink")
	if err != nil {
		return err
	}
	if _, err = peer.AddTrack(track); err != nil {
		return err
	}
	if err := peer.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP}); err != nil {
		return err
	}
	answer, err := peer.CreateAnswer(nil)
	if err != nil {
		return err
	}
	gather := webrtc.GatheringCompletePromise(peer)
	if err := peer.SetLocalDescription(answer); err != nil {
		return err
	}
	select {
	case <-gather:
	case <-time.After(8 * time.Second):
		return fmt.Errorf("gather simulator ICE candidates: %w", os.ErrDeadlineExceeded)
	}
	wire, _, err := pair.Seal(peersecurity.Description{SDP: peer.LocalDescription().SDP},
		peersecurity.Context("answer", "local", false, pair.Pin, offerIV))
	if err != nil {
		return err
	}
	if err := ws.WriteJSON(map[string]webrtc.SessionDescription{
		"answer": {Type: webrtc.SDPTypeAnswer, SDP: wire},
	}); err != nil {
		return err
	}
	frame, err := base64.StdEncoding.DecodeString(greenFrame)
	if err != nil {
		return err
	}
	ticker := time.NewTicker(time.Second / 30)
	defer ticker.Stop()
	timeout := time.After(90 * time.Second)
	samples := 0
	for {
		select {
		case <-ticker.C:
			if peer.ConnectionState() == webrtc.PeerConnectionStateConnected {
				if err := track.WriteSample(media.Sample{Data: frame, Duration: time.Second / 30}); err != nil {
					return fmt.Errorf("send simulator video: %w", err)
				}
				samples++
			}
		case <-timeout:
			return fmt.Errorf("simulator video expired after %d samples: %w", samples, os.ErrDeadlineExceeded)
		}
	}
}
