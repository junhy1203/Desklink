package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
)

var hostSupportsHEVC = sync.OnceValue(func() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, *ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=s=320x240", "-frames:v", "1", "-c:v", "hevc_nvenc", "-profile:v", "main", "-flvflags", "no_duration_filesize", "-f", "flv", "pipe:1")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd.Run() == nil
})

func preferredVideoCodec(offer webrtc.SessionDescription, av1, hevc func() bool) string {
	desc, err := offer.Unmarshal()
	if err != nil {
		return webrtc.MimeTypeH264
	}
	for _, media := range desc.MediaDescriptions {
		if media.MediaName.Media != "video" || media.MediaName.Port.Value == 0 {
			continue
		}
		for _, payload := range media.MediaName.Formats {
			name := ""
			compatible := true
			profile := "0"
			for _, a := range media.Attributes {
				if value, ok := strings.CutPrefix(a.Value, payload+" "); ok {
					switch a.Key {
					case "rtpmap":
						name = strings.ToLower(value)
					case "fmtp":
						for _, field := range strings.Split(value, ";") {
							key, setting, _ := strings.Cut(strings.TrimSpace(field), "=")
							switch strings.ToLower(key) {
							case "profile":
								profile = setting
							case "profile-id":
								compatible = compatible && setting == "1"
							case "tier-flag", "sprop-max-don-diff":
								compatible = compatible && setting == "0"
							case "tx-mode":
								compatible = compatible && strings.EqualFold(setting, "SRST")
							}
						}
					}
				}
			}
			switch name {
			case "av1/90000":
				if profile == "0" && av1() {
					return webrtc.MimeTypeAV1
				}
			case "h265/90000":
				if compatible && hevc() {
					return webrtc.MimeTypeH265
				}
			case "h264/90000":
				return webrtc.MimeTypeH264
			}
		}
		break
	}
	return webrtc.MimeTypeH264
}

func hevcParameters(data []byte) ([]byte, int, error) {
	if len(data) < 23 || data[0] != 1 {
		return nil, 0, errors.New("invalid HEVC configuration")
	}
	lengthSize := int(data[21]&3) + 1
	arrays := int(data[22])
	data = data[23:]
	var config []byte
	var types uint8
	for range arrays {
		if len(data) < 3 {
			return nil, 0, io.ErrUnexpectedEOF
		}
		kind, count := data[0]&63, int(binary.BigEndian.Uint16(data[1:3]))
		data = data[3:]
		for range count {
			if len(data) < 2 {
				return nil, 0, io.ErrUnexpectedEOF
			}
			size := int(binary.BigEndian.Uint16(data))
			data = data[2:]
			if size < 2 || size > len(data) {
				return nil, 0, errors.New("invalid HEVC parameter set length")
			}
			if kind >= 32 && kind <= 34 {
				types |= 1 << (kind - 32)
				config = append(config, 0, 0, 0, 1)
				config = append(config, data[:size]...)
			}
			data = data[size:]
		}
	}
	if types != 7 {
		return nil, 0, errors.New("missing HEVC VPS, SPS, or PPS")
	}
	return config, lengthSize, nil
}

func forwardHEVC(in io.Reader, out rtpWriter, seq *uint16, started time.Time, ready func()) error {
	r := bufio.NewReaderSize(in, 65536)
	var header [11]byte
	if _, err := io.ReadFull(r, header[:9]); err != nil {
		return err
	}
	if string(header[:3]) != "FLV" || binary.BigEndian.Uint32(header[5:9]) != 9 {
		return errors.New("invalid HEVC stream header")
	}
	payloader := codecs.H265Payloader{SkipAggregation: true}
	var data, config, unit []byte
	var lengthSize int
	var base uint32
	first := true
	for {
		if _, err := r.Discard(4); err != nil {
			return err
		}
		if _, err := io.ReadFull(r, header[:]); err != nil {
			return err
		}
		size := int(header[1])<<16 | int(header[2])<<8 | int(header[3])
		if header[0] != 9 {
			if _, err := r.Discard(size); err != nil {
				return err
			}
			continue
		}
		if size < 5 {
			return errors.New("short HEVC video tag")
		}
		if cap(data) < size {
			data = make([]byte, size+size/8)
		}
		data = data[:size]
		if _, err := io.ReadFull(r, data); err != nil {
			return err
		}
		if data[0]&0x80 == 0 || !bytes.Equal(data[1:5], []byte("hvc1")) {
			return errors.New("expected an enhanced HEVC FLV video tag")
		}
		payload := data[5:]
		switch data[0] & 15 {
		case 0:
			var err error
			config, lengthSize, err = hevcParameters(payload)
			if err != nil {
				return err
			}
			continue
		case 1:
			if len(payload) < 3 || payload[0]|payload[1]|payload[2] != 0 {
				return errors.New("HEVC picture reordering is unsupported")
			}
			payload = payload[3:]
		case 3: // CodedFramesX omits the zero composition offset.
		default:
			continue
		}
		keyframe := (data[0]>>4)&7 == 1
		if lengthSize == 0 || (first && !keyframe) {
			return errors.New("HEVC stream must start with parameters and a keyframe")
		}
		unit = unit[:0]
		if keyframe {
			unit = append(unit, config...)
		}
		for len(payload) != 0 {
			if len(payload) < lengthSize {
				return io.ErrUnexpectedEOF
			}
			var size uint32
			for _, value := range payload[:lengthSize] {
				size = size<<8 | uint32(value)
			}
			payload = payload[lengthSize:]
			if size < 2 || size > uint32(len(payload)) {
				return errors.New("invalid HEVC NAL length")
			}
			unit = append(unit, 0, 0, 0, 1)
			unit = append(unit, payload[:size]...)
			payload = payload[size:]
		}
		ms := binary.BigEndian.Uint32(header[3:7])&0xffffff | uint32(header[7])<<24
		if first {
			base = uint32(time.Since(started).Microseconds()*9/100) - ms*90
		}
		packets := payloader.Payload(1188, unit)
		if len(packets) == 0 {
			return errors.New("empty HEVC access unit")
		}
		for i, payload := range packets {
			*seq++
			pkt := rtp.Packet{Header: rtp.Header{Version: 2, Timestamp: base + ms*90, SequenceNumber: *seq, Marker: i == len(packets)-1}, Payload: payload}
			if err := out.WriteRTP(&pkt); err != nil {
				return err
			}
		}
		if first {
			first = false
			ready()
		}
	}
}
