package main

import (
	"strings"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/flexfec"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// Repair a missing AV1 fragment without waiting for a NACK round trip.
// RTX remains active for multiple losses in a group and for older viewers.
type videoFEC struct {
	interceptor.NoOp
	feedback *videoPacingFeedback
}

func (f *videoFEC) NewInterceptor(string) (interceptor.Interceptor, error) { return f, nil }

func (f *videoFEC) BindLocalStream(info *interceptor.StreamInfo, next interceptor.RTPWriter) interceptor.RTPWriter {
	if !strings.EqualFold(info.MimeType, webrtc.MimeTypeAV1) ||
		info.SSRCForwardErrorCorrection == 0 || info.PayloadTypeForwardErrorCorrection == 0 {
		return next
	}
	encoder := flexfec.NewFlexEncoder03(info.PayloadTypeForwardErrorCorrection, info.SSRCForwardErrorCorrection)
	var group [16]rtp.Packet
	var count, mediaBytes int
	var protect, started bool
	var timestamp uint32
	// The capture publisher serializes primary packets, including encoder
	// handoff. Concurrent RTX writes never touch the group.
	return interceptor.RTPWriterFunc(func(h *rtp.Header, payload []byte, attrs interceptor.Attributes) (int, error) {
		if h.SSRC != info.SSRC {
			return next.Write(h, payload, attrs)
		}
		if !started || h.Timestamp != timestamp {
			started = true
			protect = f.feedback.repairUntil.Load() > time.Now().UnixMilli()
			if !protect || h.Timestamp-timestamp > 9000 {
				count, mediaBytes = 0, 0
			}
			timestamp = h.Timestamp
		}
		if !protect {
			return next.Write(h, payload, attrs)
		}
		// The packetizers reuse their buffers on return from WriteRTP.
		slot := &group[count]
		slot.Header = h.Clone()
		slot.Payload = append(slot.Payload[:0], payload...)
		mediaBytes += slot.MarshalSize() + 48
		n, err := next.Write(h, payload, attrs)
		if err != nil {
			count, mediaBytes = 0, 0
			return n, err
		}
		count++
		if count == len(group) {
			for _, repair := range encoder.EncodeFec(group[:], 1) {
				repair.Timestamp = h.Timestamp
				wireBytes := repair.MarshalSize() + 48
				// Small, uneven groups must not consume disproportionate
				// bandwidth. Charge transmitted parity to the media pacer.
				if 12*wireBytes <= mediaBytes {
					if _, repairErr := next.Write(&repair.Header, repair.Payload, attrs); repairErr == nil {
						f.feedback.parityBytes.Add(uint32(wireBytes))
					}
				}
			}
			count, mediaBytes = 0, 0
		}
		return n, err
	})
}
