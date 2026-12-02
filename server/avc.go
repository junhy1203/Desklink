package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"time"

	"github.com/pion/rtp"
)

type rtpWriter interface{ WriteRTP(*rtp.Packet) error }

// FFmpeg writes complete, timestamped access units to a local pipe. Sending a
// large frame no longer requires a second UDP send/receive for every fragment.
func forwardAVC(in io.Reader, out rtpWriter, seq *uint16, started time.Time, ready func()) error {
	r := bufio.NewReaderSize(in, 65536)
	var header [11]byte
	if _, err := io.ReadFull(r, header[:9]); err != nil {
		return err
	}
	if string(header[:3]) != "FLV" || binary.BigEndian.Uint32(header[5:9]) != 9 {
		return errors.New("invalid FLV header")
	}
	var data, config []byte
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
			return errors.New("short video tag")
		}
		if cap(data) < size {
			data = make([]byte, size+size/8)
		}
		data = data[:size]
		if _, err := io.ReadFull(r, data); err != nil {
			return err
		}
		if data[0]&15 != 7 {
			return errors.New("expected AVC video")
		}
		switch data[1] {
		case 0:
			var err error
			config, err = avcParameters(data[5:])
			if err != nil {
				return err
			}
		case 1:
			ms := binary.BigEndian.Uint32(header[3:7])&0xffffff | uint32(header[7])<<24
			if first {
				if len(config) == 0 || data[0]>>4 != 1 {
					return errors.New("AVC stream must start with parameters and a keyframe")
				}
				base = uint32(time.Since(started).Microseconds()*9/100) - ms*90
			}
			ts := base + ms*90 // encoder has no B-frames
			if data[0]>>4 == 1 {
				if err := sendNALs(config, ts, seq, out, false); err != nil {
					return err
				}
			}
			if err := sendNALs(data[5:], ts, seq, out, true); err != nil {
				return err
			}
			if first {
				first = false
				ready()
			}
		}
	}
}

func avcParameters(data []byte) ([]byte, error) {
	if len(data) < 7 || data[0] != 1 || data[4]&3 != 3 {
		return nil, errors.New("invalid AVC configuration")
	}
	count := int(data[5] & 31)
	data = data[6:]
	var result []byte
	for group := 0; group < 2; group++ {
		if group == 1 {
			if len(data) == 0 {
				return nil, io.ErrUnexpectedEOF
			}
			count = int(data[0])
			data = data[1:]
		}
		for i := 0; i < count; i++ {
			if len(data) < 2 {
				return nil, io.ErrUnexpectedEOF
			}
			n := int(binary.BigEndian.Uint16(data))
			data = data[2:]
			if n == 0 || len(data) < n {
				return nil, io.ErrUnexpectedEOF
			}
			result = binary.BigEndian.AppendUint32(result, uint32(n))
			result = append(result, data[:n]...)
			data = data[n:]
		}
	}
	return result, nil
}

// RFC 6184 single NAL and FU-A packetization. Keep a stable clock and sequence
// across live encoder changes, and mark only the final packet of an access unit.
func sendNALs(data []byte, ts uint32, seq *uint16, out rtpWriter, mark bool) error {
	return packetizeAVC(data, ts, seq, out, mark, false)
}

func packetizeAVC(data []byte, ts uint32, seq *uint16, out rtpWriter, mark, annexB bool) error {
	const mtu = 1188
	var fragment [mtu]byte
	pkt := rtp.Packet{Header: rtp.Header{Version: 2, Timestamp: ts}}
	write := func(payload []byte, last bool) error {
		*seq++
		pkt.SequenceNumber = *seq
		pkt.Marker = last && mark
		pkt.Payload = payload
		return out.WriteRTP(&pkt)
	}
	if annexB {
		first := bytes.Index(data, []byte{0, 0, 1})
		if first < 0 || len(bytes.Trim(data[:first], "\x00")) != 0 || first+3 == len(data) {
			return errors.New("invalid H.264 start code")
		}
		data = data[first+3:]
	}
	for len(data) > 0 {
		var nal []byte
		if annexB {
			next := bytes.Index(data, []byte{0, 0, 1})
			if next < 0 {
				nal, data = data, nil
			} else {
				nal, data = data[:next], data[next+3:]
			}
			nal = bytes.TrimRight(nal, "\x00")
			if len(nal) == 0 {
				return errors.New("empty H.264 NAL")
			}
		} else {
			if len(data) < 4 {
				return io.ErrUnexpectedEOF
			}
			n := int(binary.BigEndian.Uint32(data))
			data = data[4:]
			if n < 1 || n > len(data) {
				return errors.New("invalid NAL length")
			}
			nal, data = data[:n], data[n:]
		}
		if len(nal) <= mtu {
			if err := write(nal, len(data) == 0); err != nil {
				return err
			}
			continue
		}
		fragment[0] = nal[0]&0xe0 | 28
		fragment[1] = nal[0]&31 | 0x80
		for body := nal[1:]; len(body) > 0; {
			used := copy(fragment[2:], body)
			body = body[used:]
			if len(body) == 0 {
				fragment[1] |= 0x40
			}
			if err := write(fragment[:2+used], len(data) == 0 && len(body) == 0); err != nil {
				return err
			}
			fragment[1] &^= 0x80
		}
	}
	return nil
}
