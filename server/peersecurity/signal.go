// Package peersecurity protects the descriptions exchanged before a WebRTC handshake.
package peersecurity

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"strings"
	"time"

	"github.com/pion/webrtc/v4"
)

var encoding = base64.RawURLEncoding.Strict()
var ErrSignal = errors.New("invalid authenticated session description")

type Pair struct {
	Key       string
	Pin       string
	PEM       string
	LastOffer int64
}

func NewPair() (Pair, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return Pair{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return Pair{}, err
	}
	cert, err := webrtc.NewCertificate(key, x509.Certificate{SerialNumber: serial, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().AddDate(3, 0, 0)})
	if err != nil {
		return Pair{}, err
	}
	pem, err := cert.PEM()
	if err != nil {
		return Pair{}, err
	}
	fp, err := cert.GetFingerprints()
	if err != nil {
		return Pair{}, err
	}
	raw, err := hex.DecodeString(strings.ReplaceAll(fp[0].Value, ":", ""))
	if err != nil {
		return Pair{}, err
	}
	var secret [32]byte
	if _, err = rand.Read(secret[:]); err != nil {
		return Pair{}, err
	}
	return Pair{Key: encoding.EncodeToString(secret[:]), Pin: encoding.EncodeToString(raw), PEM: pem}, nil
}

// A direct invitation is single use. Its authenticated answer pins the fresh DTLS certificate.
func Direct(code string) Pair {
	digest := sha256.Sum256([]byte(code))
	return Pair{Key: encoding.EncodeToString(digest[:]), Pin: "local"}
}

type Description struct {
	SDP     string          `json:"sdp"`
	Time    int64           `json:"time,omitempty"`
	Quality json.RawMessage `json:"quality,omitempty"`
	Trickle bool            `json:"trickle,omitempty"`
}

func Context(role, device string, view bool, pin, offerIV string) string {
	mode := "control"
	if view {
		mode = "view"
	}
	return strings.Join([]string{"desklink-signal-v1", role, device, mode, pin, offerIV}, "\n")
}

func (p Pair) aead() (cipher.AEAD, error) {
	key, err := encoding.DecodeString(p.Key)
	if err != nil || len(key) != 32 {
		return nil, ErrSignal
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func (p Pair) Seal(data Description, context string) (string, string, error) {
	aead, err := p.aead()
	if err != nil {
		return "", "", err
	}
	plain, err := json.Marshal(data)
	if err != nil {
		return "", "", err
	}
	iv := make([]byte, aead.NonceSize())
	if _, err = rand.Read(iv); err != nil {
		return "", "", err
	}
	nonce := encoding.EncodeToString(iv)
	body := aead.Seal(nil, iv, plain, []byte(context))
	return strings.Join([]string{"DL1", p.Pin, nonce, encoding.EncodeToString(body)}, "."), nonce, nil
}

func (p Pair) Open(wire, context string) (Description, string, error) {
	var data Description
	fields := strings.SplitN(wire, ".", 4)
	if len(wire) > 120000 || len(fields) != 4 || fields[0] != "DL1" || fields[1] != p.Pin {
		return data, "", ErrSignal
	}
	aead, err := p.aead()
	if err != nil {
		return data, "", err
	}
	iv, err := encoding.DecodeString(fields[2])
	if err != nil || len(iv) != aead.NonceSize() {
		return data, "", ErrSignal
	}
	body, err := encoding.DecodeString(fields[3])
	if err != nil {
		return data, "", ErrSignal
	}
	plain, err := aead.Open(nil, iv, body, []byte(context))
	if err != nil || json.Unmarshal(plain, &data) != nil || data.SDP == "" {
		return Description{}, "", ErrSignal
	}
	return data, fields[2], nil
}
