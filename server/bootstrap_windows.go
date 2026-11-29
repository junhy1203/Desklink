package main

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"golang.org/x/sys/windows"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"
)

const encoderSHA256 = "ed8f66cb877087a96f5bbb40a2944f0e764f2ad8870d5cb647360d912e62bc07"
const encoderSize = 110590976

func verifyEncoder(path string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() != encoderSize {
		return errors.New("FFmpeg executable size mismatch")
	}
	hash := sha256.New()
	if _, err = io.Copy(hash, io.LimitReader(file, encoderSize+1)); err != nil {
		return err
	}
	if hex.EncodeToString(hash.Sum(nil)) != encoderSHA256 {
		return errors.New("FFmpeg executable hash mismatch")
	}
	return nil
}

func dialog(message string) {
	title, _ := windows.UTF16PtrFromString("Desklink")
	body, _ := windows.UTF16PtrFromString(message)
	windows.NewLazySystemDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(body)), uintptr(unsafe.Pointer(title)), 0x40)
}
func encoderPath() (string, error) {
	if v := os.Getenv("DESK_FFMPEG"); v != "" {
		return v, nil
	}
	base := os.Getenv("LOCALAPPDATA")
	installed := filepath.Join(base, "RemoteDeskTools", "ffmpeg-9.1-essentials_build", "bin", "ffmpeg.exe")
	if err := verifyEncoder(installed); err == nil {
		return installed, nil
	}
	dir := filepath.Join(base, "Desklink", "encoder-9.1")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	dest := filepath.Join(dir, "ffmpeg.exe")
	if err := verifyEncoder(dest); err == nil {
		return dest, nil
	}
	dialog("첫 실행에 필요한 FFmpeg 9.1을 다운로드합니다 (약 120 MB). 완료되면 호스트 창이 열립니다.")
	client := http.Client{Timeout: 4 * time.Minute}
	resp, err := client.Get("https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.1-essentials_build.zip")
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return "", fmt.Errorf("FFmpeg download: %s", resp.Status)
	}
	temp, err := os.CreateTemp(dir, "download-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(temp.Name())
	hash := sha256.New()
	_, err = io.Copy(io.MultiWriter(temp, hash), io.LimitReader(resp.Body, 160<<20))
	temp.Close()
	if err != nil {
		return "", err
	}
	if hex.EncodeToString(hash.Sum(nil)) != "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd" {
		return "", fmt.Errorf("FFmpeg archive hash mismatch")
	}
	archive, err := zip.OpenReader(temp.Name())
	if err != nil {
		return "", err
	}
	defer archive.Close()
	for _, z := range archive.File {
		if strings.HasSuffix(z.Name, "/bin/ffmpeg.exe") {
			src, err := z.Open()
			if err != nil {
				return "", err
			}
			defer src.Close()
			f, err := os.CreateTemp(dir, "encoder-*")
			if err != nil {
				return "", err
			}
			defer os.Remove(f.Name())
			_, err = io.Copy(f, src)
			cerr := f.Close()
			if err != nil {
				return "", err
			}
			if cerr != nil {
				return "", cerr
			}
			if err := verifyEncoder(f.Name()); err != nil {
				return "", err
			}
			return dest, os.Rename(f.Name(), dest)
		}
	}
	return "", fmt.Errorf("FFmpeg executable missing")
}
