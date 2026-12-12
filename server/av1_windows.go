package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
)

var hostSupportsAV1 = sync.OnceValue(func() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, *ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=s=320x240", "-frames:v", "1", "-c:v", "av1_nvenc", "-f", "ivf", "pipe:1")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd.Run() == nil
})

func forwardAV1(in io.Reader, out rtpWriter, seq *uint16, started time.Time, ready func()) error {
	r := bufio.NewReaderSize(in, 65536)
	var header [32]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return err
	}
	if string(header[:4]) != "DKIF" || binary.LittleEndian.Uint16(header[4:6]) != 0 ||
		binary.LittleEndian.Uint16(header[6:8]) != 32 || string(header[8:12]) != "AV01" {
		return errors.New("invalid AV1 IVF header")
	}
	rate := uint64(binary.LittleEndian.Uint32(header[16:20]))
	scale := uint64(binary.LittleEndian.Uint32(header[20:24]))
	if rate == 0 || scale == 0 {
		return errors.New("invalid AV1 IVF time base")
	}
	var data []byte
	var base uint32
	var firstPTS, lastPTS uint64
	first := true
	for {
		if _, err := io.ReadFull(r, header[:12]); err != nil {
			return err
		}
		size := int(binary.LittleEndian.Uint32(header[:4]))
		pts := binary.LittleEndian.Uint64(header[4:12])
		if size < 1 || size > 32<<20 || (!first && pts <= lastPTS) {
			return errors.New("invalid AV1 IVF frame")
		}
		if cap(data) < size {
			data = make([]byte, size+size/8)
		}
		data = data[:size]
		if _, err := io.ReadFull(r, data); err != nil {
			return err
		}
		if first {
			firstPTS = pts
			base = uint32(time.Since(started).Microseconds() * 9 / 100)
		}
		lastPTS = pts
		if pts-firstPTS > ^uint64(0)/(scale*90000) {
			return errors.New("AV1 IVF timestamp overflow")
		}
		timestamp := base + uint32((pts-firstPTS)*scale*90000/rate)
		if err := packetizeAV1(data, timestamp, seq, out, first); err != nil {
			return err
		}
		if first {
			first = false
			ready()
		}
	}
}

const av1PayloadMTU = 1188

// NVENC normally emits one size-delimited frame OBU between sequence headers.
// Leave extensions, multi-OBU pictures and sequence starts to the full payloader.
func singleAV1Frame(data []byte) []byte {
	if len(data) >= 2 && data[0] == 0x12 && data[1] == 0 { // empty temporal delimiter
		data = data[2:]
	}
	if len(data) < 3 || data[0] != 0x32 {
		return nil
	}
	size, n := binary.Uvarint(data[1:])
	if n < 1 || n > 4 || size == 0 || size != uint64(len(data)-1-n) {
		return nil
	}
	return data[1+n:]
}

// As in packetizeAVC, WriteRTP consumes the fragment synchronously. Keep one
// scratch packet instead of allocating a frame copy and a slice per fragment.
func writeAV1Frame(body []byte, ts uint32, seq *uint16, out rtpWriter) error {
	const capacity = av1PayloadMTU - 1 // one aggregation header per packet
	if publisher, ok := out.(*capturePublisher); ok {
		size := len(body) + 1 // OBU header without the size field
		count := (size + capacity - 1) / capacity
		publisher.frameWireBytes = int64(size + count*(1+videoPacketOverhead))
	}
	var fragment [av1PayloadMTU]byte
	packet := rtp.Packet{Header: rtp.Header{Version: 2, Timestamp: ts}}
	fragment[1] = 0x30
	offset, flags := 2, byte(0x10) // W=1
	for len(body) > 0 {
		n := copy(fragment[offset:], body)
		body = body[n:]
		fragment[0] = flags
		if len(body) != 0 {
			fragment[0] |= 0x40 // Y: continues in next packet
		}
		*seq++
		packet.SequenceNumber = *seq
		packet.Marker = len(body) == 0
		packet.Payload = fragment[:offset+n]
		if err := out.WriteRTP(&packet); err != nil {
			return err
		}
		offset, flags = 1, 0x90 // Z=1, W=1
	}
	return nil
}

func packetizeAV1(data []byte, timestamp uint32, seq *uint16, out rtpWriter, first bool) error {
	if !first {
		if body := singleAV1Frame(data); body != nil {
			return writeAV1Frame(body, timestamp, seq, out)
		}
	}
	packets := (&codecs.AV1Payloader{}).Payload(av1PayloadMTU, data)
	if len(packets) == 0 || (first && packets[0][0]&8 == 0) {
		return errors.New("AV1 stream must start with a sequence header")
	}
	if publisher, ok := out.(*capturePublisher); ok {
		var wireBytes int64
		for _, payload := range packets {
			wireBytes += int64(len(payload) + videoPacketOverhead)
		}
		publisher.frameWireBytes = wireBytes
	}
	for i, payload := range packets {
		*seq++
		pkt := rtp.Packet{Header: rtp.Header{Version: 2, Timestamp: timestamp, SequenceNumber: *seq, Marker: i == len(packets)-1}, Payload: payload}
		if err := out.WriteRTP(&pkt); err != nil {
			return err
		}
	}
	return nil
}
