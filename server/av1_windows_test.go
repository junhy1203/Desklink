package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"os/exec"
	"slices"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestAV1IVFPacketization(t *testing.T) {
	header := make([]byte, 32)
	copy(header, "DKIF")
	binary.LittleEndian.PutUint16(header[6:], 32)
	copy(header[8:], "AV01")
	binary.LittleEndian.PutUint32(header[16:], 60)
	binary.LittleEndian.PutUint32(header[20:], 1)
	input := bytes.NewBuffer(header)
	writeFrame := func(pts uint64, frame []byte) {
		var prefix [12]byte
		binary.LittleEndian.PutUint32(prefix[:], uint32(len(frame)))
		binary.LittleEndian.PutUint64(prefix[4:], pts)
		input.Write(prefix[:])
		input.Write(frame)
	}
	writeFrame(0, []byte{0x0a, 1, 1, 0x32, 2, 0x00, 0x00})
	large := binary.AppendUvarint([]byte{0x32}, 1400)
	writeFrame(1, append(large, make([]byte, 1400)...))
	sink := new(packetCapture)
	var seq uint16
	ready := 0
	err := forwardAV1(input, sink, &seq, time.Now(), func() { ready++ })
	if !errors.Is(err, io.EOF) || ready != 1 || len(sink.packets) != 3 {
		t.Fatalf("AV1 capture: %v, %d ready calls, %d packets", err, ready, len(sink.packets))
	}
	first, second, last := sink.packets[0], sink.packets[1], sink.packets[2]
	if first.Payload[0]&8 == 0 || !first.Marker || second.Marker || !last.Marker || second.Timestamp-first.Timestamp != 1500 || last.Timestamp != second.Timestamp {
		t.Fatal("incorrect AV1 sequence flag, frame marker, or timestamp")
	}
}

func TestAV1OfferFallback(t *testing.T) {
	const prefix = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 45 46 47\r\na=rtpmap:45 AV1/90000\r\na=rtpmap:46 H265/90000\r\na=rtpmap:47 H264/90000\r\n"
	for _, tc := range []struct {
		av1, hevc bool
		profile   string
		want      string
	}{
		{true, true, "0", webrtc.MimeTypeAV1},
		{true, true, "1", webrtc.MimeTypeH265},
		{false, true, "0", webrtc.MimeTypeH265},
		{false, false, "0", webrtc.MimeTypeH264},
	} {
		offer := webrtc.SessionDescription{SDP: prefix + "a=fmtp:45 profile=" + tc.profile + "\r\n"}
		got := preferredVideoCodec(offer, func() bool { return tc.av1 }, func() bool { return tc.hevc })
		if got != tc.want {
			t.Errorf("profile %s, AV1=%t HEVC=%t: got %q, want %q", tc.profile, tc.av1, tc.hevc, got, tc.want)
		}
	}
}

func TestAV1NVENCOutputMatchesRTP(t *testing.T) {
	path := os.Getenv("DESK_FFMPEG")
	if path == "" || os.Getenv("DESK_TEST_AV1_SYNTHETIC") != "1" {
		t.Skip("requires NVIDIA and the packaged FFmpeg")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	q := Quality{FPS: 60, Mbps: 36, Preset: 3}
	args := q.encoderArgs(display{width: 2360, height: 1640}, webrtc.MimeTypeAV1)
	args[slices.Index(args, "-i")+1] = "testsrc2=size=2360x1640:rate=60:duration=2,scroll=horizontal=0.017:vertical=0.013"
	cmd := exec.CommandContext(ctx, path, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	encoded, err := cmd.Output()
	if err != nil {
		t.Fatalf("AV1 encode: %v\n%s", err, stderr.String())
	}
	sink := new(packetCapture)
	var seq uint16
	if err := forwardAV1(bytes.NewReader(encoded), sink, &seq, time.Now(), func() {}); !errors.Is(err, io.EOF) {
		t.Fatal(err)
	}
	var frames, sequences, size int
	var last uint32
	for _, packet := range sink.packets {
		size += len(packet.Payload)
		if packet.Payload[0]&8 != 0 {
			sequences++
		}
		if packet.Marker {
			if frames != 0 && packet.Timestamp-last != 1500 {
				t.Fatalf("RTP did not preserve 60fps at frame %d", frames)
			}
			frames++
			last = packet.Timestamp
		}
	}
	if frames != 120 || sequences != 2 || size*8 > 2*45_000_000 {
		t.Fatalf("frames=%d sequence-headers=%d, %.2f Mbps RTP payload", frames, sequences, float64(size*8)/2e6)
	}
	t.Logf("%d AV1 frames with %d sequence headers, %.2f Mbps RTP video payload", frames, sequences, float64(size*8)/2e6)
}
