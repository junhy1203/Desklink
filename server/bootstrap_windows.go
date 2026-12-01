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

const (
	encoderVersion       = "2026-11-26-git-17de9f8597"
	encoderBuild         = "ffmpeg-" + encoderVersion + "-essentials_build"
	encoderURL           = "https://github.com/GyanD/codexffmpeg/releases/download/" + encoderVersion + "/" + encoderBuild + ".zip"
	encoderArchiveSHA256 = "22b6818d6f3e53fa7b1fea9478f8a6f85f4db1f7af500387496701b09bf64e56"
	encoderSHA256        = "21364f84504cff819954046b5664509cbac0f70dc23392f11a6310c9fc56672b"
	encoderSize          = 111684096
)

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
func encoderPath(graphical bool) (string, error) {
	if v := os.Getenv("DESK_FFMPEG"); v != "" {
		return v, nil
	}
	base := os.Getenv("LOCALAPPDATA")
	installed := filepath.Join(base, "RemoteDeskTools", encoderBuild, "bin", "ffmpeg.exe")
	if err := verifyEncoder(installed); err == nil {
		return installed, nil
	}
	dir := filepath.Join(base, "Desklink", "encoder-"+encoderVersion)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	dest := filepath.Join(dir, "ffmpeg.exe")
	if err := verifyEncoder(dest); err == nil {
		return dest, nil
	}
	if graphical {
		dialog("정지 화면에서도 설정한 FPS를 유지하는 영상 엔진을 다운로드합니다 (약 121 MB).")
	}
	client := http.Client{Timeout: 4 * time.Minute}
	resp, err := client.Get(encoderURL)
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
	if hex.EncodeToString(hash.Sum(nil)) != encoderArchiveSHA256 {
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
