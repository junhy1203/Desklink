package main

import (
	"bytes"
	"errors"
	"testing"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/flexfec"
	"github.com/pion/rtp"
)

func TestAV1ParityUsesOriginalPacketsAndHonorsWireBudget(t *testing.T) {
	feedback := new(videoPacingFeedback)
	f := videoFEC{feedback: feedback}
	info := &interceptor.StreamInfo{MimeType: "video/AV1", SSRC: 7, SSRCForwardErrorCorrection: 8, PayloadTypeForwardErrorCorrection: 49}
	var media []rtp.Packet
	var repairs []*rtp.Packet
	var repairFailed bool
	w := f.BindLocalStream(info, interceptor.RTPWriterFunc(func(h *rtp.Header, p []byte, _ interceptor.Attributes) (int, error) {
		packet := &rtp.Packet{Header: *h, Payload: p}
		if h.SSRC == info.SSRC {
			media = append(media, *packet.Clone())
		} else if repairFailed {
			return 0, errors.New("failed optional parity write")
		} else {
			repairs = append(repairs, packet.Clone())
		}
		return len(p), nil
	}))
	h := rtp.Header{Version: 2, PayloadType: 45, SSRC: 7}
	storage := make([]byte, 1000)
	writeGroup := func(uneven bool) {
		h.Timestamp += 1500
		media = media[:0]
		for i := range 16 {
			h.SequenceNumber++
			storage[i]++
			size := len(storage)
			if uneven && i > 0 {
				size = 10
			}
			if n, err := w.Write(&h, storage[:size], nil); err != nil || n != size {
				t.Fatalf("primary write %d/%d: %v", n, size, err)
			}
		}
	}
	writeGroup(false)
	if len(repairs) != 0 {
		t.Fatal("clean stream sent unsolicited parity")
	}
	feedback.observe(time.Now(), true)
	writeGroup(false)
	want := flexfec.NewFlexEncoder03(49, 8).EncodeFec(media, 1)
	if len(want) != 1 || len(repairs) != 1 || !bytes.Equal(repairs[0].Payload, want[0].Payload) ||
		repairs[0].Timestamp != h.Timestamp || feedback.parityBytes.Swap(0) != uint32(repairs[0].MarshalSize()+48) {
		t.Fatal("parity did not protect the original media or account for its wire bytes")
	}
	writeGroup(true)
	repairFailed = true
	writeGroup(false)
	if len(repairs) != 1 || feedback.parityBytes.Load() != 0 {
		t.Fatal("over-budget or failed parity was charged to the stream")
	}
}
