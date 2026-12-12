package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
)

func TestEncoderPipeAcceptsGameFrameBeforeReaderResumes(t *testing.T) {
	q := Quality{FPS: 75, Mbps: 200}
	reader, writer, err := encoderPipe(q)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	defer writer.Close()
	frame := bytes.Repeat([]byte{0x5a}, q.Mbps*125000/q.FPS)
	done := make(chan error, 1)
	go func() {
		_, err := writer.Write(frame)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		reader.Close() // unblock the write before closing its handle
		t.Fatal("encoder blocked while sending one nominal game frame")
	}
	writer.Close()
	got, err := io.ReadAll(reader)
	if err != nil || !bytes.Equal(got, frame) {
		t.Fatalf("frame read returned %d bytes, err %v", len(got), err)
	}
}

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

func TestSingleAV1FrameMatchesPayloader(t *testing.T) {
	for _, size := range []int{1, 127, 128, 1185, 1186, 1187, 2373, 2374, 16384, 318325} {
		for _, prefix := range [][]byte{{0x32}, {0x12, 0, 0x32}} {
			data := binary.AppendUvarint(bytes.Clone(prefix), uint64(size))
			for i := range size {
				data = append(data, byte(i))
			}
			want := (&codecs.AV1Payloader{}).Payload(av1PayloadMTU, data)
			if len(singleAV1Frame(data)) != size {
				t.Fatalf("missed frame of %d bytes", size)
			}
			sink := new(packetCapture)
			pub := &capturePublisher{active: true, out: sink, clock: &videoClock{sequence: 65534}}
			seq := uint16(65534)
			if err := packetizeAV1(data, 1234, &seq, pub, false); err != nil {
				t.Fatal(err)
			}
			if len(sink.packets) != len(want) || seq != uint16(65534+len(want)) {
				t.Fatalf("size %d: %d packets, sequence %d", size, len(sink.packets), seq)
			}
			var wire int64
			for i, payload := range want {
				p := sink.packets[i]
				wire += int64(len(payload) + videoPacketOverhead)
				if !bytes.Equal(p.Payload, payload) || p.Marker != (i == len(want)-1) ||
					p.Timestamp != 1234 || p.SequenceNumber != uint16(65535+i) {
					t.Fatalf("size %d: packet %d differs from Pion", size, i)
				}
			}
			if pub.frameWireBytes != wire {
				t.Fatalf("wire size %d, want %d", pub.frameWireBytes, wire)
			}
		}
	}
	for _, other := range [][]byte{{0x32, 1, 1, 0x32, 1, 2}, {0x32, 0x80, 0x80}, {0x36, 0, 1, 1}, {0x0a, 1, 1}} {
		if singleAV1Frame(other) != nil {
			t.Fatalf("expected full payloader for %x", other)
		}
	}
}

func BenchmarkAV1Frame(b *testing.B) {
	const size = 256 << 10
	data := append(binary.AppendUvarint([]byte{0x32}, size), make([]byte, size)...)
	sink := testPacketWriter(func(*rtp.Packet) error { return nil })
	b.Run("PionPayload", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			(&codecs.AV1Payloader{}).Payload(av1PayloadMTU, data)
		}
	})
	b.Run("SingleFrameRTP", func(b *testing.B) {
		b.ReportAllocs()
		var seq uint16
		for b.Loop() {
			if err := packetizeAV1(data, 1234, &seq, sink, false); err != nil {
				b.Fatal(err)
			}
		}
	})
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

func TestNativeAV1MicrosecondTimestampsAndSequenceHeader(t *testing.T) {
	var stream bytes.Buffer
	stream.WriteString("DLA1")
	appendFrame := func(pts uint64, obu []byte) {
		header := binary.LittleEndian.AppendUint32(nil, uint32(len(obu)))
		stream.Write(binary.LittleEndian.AppendUint64(header, pts))
		stream.Write(obu)
	}
	appendFrame(100, []byte{0x0a, 1, 1, 0x32, 2, 0, 0})
	appendFrame(13433, []byte{0x32, 2, 0, 0})
	sink := new(packetCapture)
	var seq uint16
	var publishing, ready int
	err := forwardNativeVideo(&stream, webrtc.MimeTypeAV1, sink, &seq, time.Now(), func() { publishing++ }, func() { ready++ })
	if !errors.Is(err, io.EOF) || publishing != 1 || ready != 1 || len(sink.packets) != 2 {
		t.Fatalf("native AV1: %v, callbacks %d/%d, packets %d", err, publishing, ready, len(sink.packets))
	}
	a, b := sink.packets[0], sink.packets[1]
	if !a.Marker || !b.Marker || a.Payload[0]&8 == 0 || b.Timestamp-a.Timestamp != 1200 {
		t.Fatal("expected a sequence start and one frame period at 75 fps")
	}
}

func TestAV1NVENCOutputMatchesRTP(t *testing.T) {
	path := os.Getenv("DESK_FFMPEG")
	if path == "" || os.Getenv("DESK_TEST_AV1_SYNTHETIC") != "1" {
		t.Skip("requires NVIDIA and the packaged FFmpeg")
	}
	t.Run("fixed-cadence", func(t *testing.T) {
		testAV1NVENCRTP(t, path, display{width: 2360, height: 1640}, Quality{FPS: 60, Mbps: 36, Preset: 3},
			"testsrc2=size=2360x1640:rate=60:duration=2,scroll=horizontal=0.017:vertical=0.013",
			120, 4, 90_000_000)
	})
	t.Run("repeats-through-capture-gap", func(t *testing.T) {
		testAV1NVENCRTP(t, path, display{width: 320, height: 240}, Quality{FPS: 60, Mbps: 4, Preset: 3},
			"testsrc2=size=320x240:rate=60:duration=0.5,select='not(between(n,5,7))'",
			24, 1, 4_000_000)
	})
	t.Run("still-source-at-requested-fps", func(t *testing.T) {
		testAV1NVENCRTP(t, path, display{width: 320, height: 240}, Quality{FPS: 75, Mbps: 4, Preset: 3},
			"color=size=320x240:rate=60:duration=0.5", 30, 1, 4_000_000)
	})
}

func testAV1NVENCRTP(t *testing.T, path string, output display, q Quality, source string, expectedFrames, expectedSequences, bitrateBudget int) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	args := q.encoderArgs(output, webrtc.MimeTypeAV1)
	graph := slices.Index(args, "-filter_complex")
	if graph == -1 {
		t.Fatal("missing capture filter graph")
	}
	args[graph+1] = source + "[desktop]"
	args = slices.Insert(args, len(args)-1, "-frames:v", fmt.Sprint(expectedFrames))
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
	var firstTimestamp uint32
	for _, packet := range sink.packets {
		size += len(packet.Payload)
		if packet.Payload[0]&8 != 0 {
			sequences++
		}
		if packet.Marker {
			if frames == 0 {
				firstTimestamp = packet.Timestamp
			}
			want := uint32(frames * 90000 / q.FPS)
			if elapsed := packet.Timestamp - firstTimestamp; elapsed != want {
				t.Fatalf("RTP timestamp at frame %d: got %d, want %d at %d FPS", frames, elapsed, want, q.FPS)
			}
			frames++
		}
	}
	if frames != expectedFrames || sequences != expectedSequences || size*8 > bitrateBudget {
		t.Fatalf("frames=%d sequence-headers=%d, %d RTP payload bits", frames, sequences, size*8)
	}
	t.Logf("%d AV1 frames with %d sequence headers, %d RTP payload bits", frames, sequences, size*8)
}
