package main

import (
	"desklink.local/server/peersecurity"
	"encoding/json"
	"time"

	"github.com/pion/webrtc/v4"
)

func (req *offer) authenticate(pair peersecurity.Pair, device string) bool {
	if req.SDP.Type != webrtc.SDPTypeOffer {
		return false
	}
	data, nonce, err := pair.Open(req.SDP.SDP, peersecurity.Context("offer", device, req.ViewOnly, pair.Pin, ""))
	if err != nil {
		return false
	}
	if pair.PEM != "" {
		now := time.Now()
		if data.Time <= pair.LastOffer || data.Time < now.Add(-5*time.Minute).UnixMilli() || data.Time > now.Add(5*time.Minute).UnixMilli() {
			return false
		}
		req.certificate, err = webrtc.CertificateFromPEM(pair.PEM)
		if err != nil || !req.certificate.Expires().After(now) {
			return false
		}
	}
	var quality initialVideoQuality
	if len(data.Quality) > 0 && json.Unmarshal(data.Quality, &quality) != nil {
		return false
	}
	pair.LastOffer = data.Time
	req.Quality = quality
	req.Trickle = data.Trickle
	req.pair = pair
	req.SDP.SDP = data.SDP
	req.answerContext = peersecurity.Context("answer", device, req.ViewOnly, pair.Pin, nonce)
	return true
}
