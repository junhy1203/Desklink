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

func packetizeAV1(data []byte, timestamp uint32, seq *uint16, out rtpWriter, first bool) error {
	packets := (&codecs.AV1Payloader{}).Payload(1188, data)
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
