package main

import (
	"archive/zip"
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"testing"
)

func makeUpdateZip(t *testing.T, entries map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	archive := zip.NewWriter(&buf)
	for name, data := range entries {
		entry, err := archive.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestWindowsHostUpdateVerifiesSignatureProductAndPayload(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	good := makeUpdateZip(t, map[string][]byte{"Desklink-Windows.msi": []byte("installer")})
	modified := makeUpdateZip(t, map[string][]byte{"Desklink-Windows.msi": []byte("modified")})
	for _, tc := range []struct {
		name, version string
		payload       []byte
		badSignature  bool
		wantUpdate    bool
		wantError     bool
	}{
		{"valid", "desklink-windows-v255.0.0", good, false, true, false},
		{"same", "desklink-windows-v" + hostVersion, good, false, false, false},
		{"downgrade", "desklink-windows-v0.0.0", good, false, false, false},
		{"different product", "0.1.5-frame-handoff", good, false, false, true},
		{"modified payload", "desklink-windows-v255.0.0", modified, false, false, true},
		{"modified signature", "desklink-windows-v255.0.0", good, true, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			manifest, err := json.Marshal(updateManifest{Version: tc.version, SchemaVersion: 1, SHA256: fmt.Sprintf("%x", sha256.Sum256(good))})
			if err != nil {
				t.Fatal(err)
			}
			digest := sha256.Sum256(manifest)
			signature, err := rsa.SignPSS(rand.Reader, key, crypto.SHA256, digest[:], &rsa.PSSOptions{SaltLength: rsa.PSSSaltLengthEqualsHash})
			if err != nil {
				t.Fatal(err)
			}
			if tc.badSignature {
				signature[0] ^= 1
			}
			archive := makeUpdateZip(t, map[string][]byte{"release.json": manifest, "release.sig": signature, "payload.zip": tc.payload})
			update, err := verifyHostUpdate(bytes.NewReader(archive), int64(len(archive)), &key.PublicKey)
			if (err != nil) != tc.wantError || (update != nil) != tc.wantUpdate {
				t.Fatalf("unexpected update=%v error=%v", update != nil, err)
			}
			if update != nil {
				f, err := update.files.Open("Desklink-Windows.msi")
				if err != nil {
					t.Fatal(err)
				}
				defer f.Close()
				data, err := io.ReadAll(f)
				if err != nil || string(data) != "installer" {
					t.Fatalf("verified installer: %q, %v", data, err)
				}
			}
		})
	}
}
