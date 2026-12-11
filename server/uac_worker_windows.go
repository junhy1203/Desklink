package main

import (
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	uacWidth            = 1280
	uacHeight           = 720
	uacMaxDimension     = 4096
	uacFPS              = 10
	uacFrame            = 1
	uacClick            = 2
	uacFramePointer     = 3
	uacFrameReady       = 0
	uacFrameNoPrompt    = 1
	uacFrameUnavailable = 2
	uacFrameEnded       = 3
)

var (
	uacUser32              = windows.NewLazySystemDLL("user32.dll")
	uacGdi32               = windows.NewLazySystemDLL("gdi32.dll")
	uacGetThreadDesktop    = uacUser32.NewProc("GetThreadDesktop")
	uacGetUserObjectInfo   = uacUser32.NewProc("GetUserObjectInformationW")
	uacGetForegroundWindow = uacUser32.NewProc("GetForegroundWindow")
	uacGetWindowProcess    = uacUser32.NewProc("GetWindowThreadProcessId")
	uacGetWindowRect       = uacUser32.NewProc("GetWindowRect")
	uacMonitorFromWindow   = uacUser32.NewProc("MonitorFromWindow")
	uacGetMonitorInfo      = uacUser32.NewProc("GetMonitorInfoW")
	uacWindowFromPoint     = uacUser32.NewProc("WindowFromPoint")
	uacGetAncestor         = uacUser32.NewProc("GetAncestor")
	uacGetDC               = uacUser32.NewProc("GetDC")
	uacReleaseDC           = uacUser32.NewProc("ReleaseDC")
	uacGetSystemMetrics    = uacUser32.NewProc("GetSystemMetrics")
	uacSendInput           = uacUser32.NewProc("SendInput")
	uacDPIContext          = uacUser32.NewProc("SetThreadDpiAwarenessContext")
	uacCreateDC            = uacGdi32.NewProc("CreateCompatibleDC")
	uacCreateBitmap        = uacGdi32.NewProc("CreateDIBSection")
	uacSelectBitmap        = uacGdi32.NewProc("SelectObject")
	uacDeleteObject        = uacGdi32.NewProc("DeleteObject")
	uacDeleteDC            = uacGdi32.NewProc("DeleteDC")
	uacStretchBlt          = uacGdi32.NewProc("StretchBlt")
	uacSetStretchBltMode   = uacGdi32.NewProc("SetStretchBltMode")
	uacSetBrushOrg         = uacGdi32.NewProc("SetBrushOrgEx")
	uacGdiFlush            = uacGdi32.NewProc("GdiFlush")
)

type uacRect struct{ left, top, right, bottom int32 }
type uacSize struct{ width, height int32 }

func (size uacSize) rawSize() uacSize {
	if size.width <= uacMaxDimension && size.height <= uacMaxDimension {
		return size
	}
	frame := (uacSize{uacMaxDimension, uacMaxDimension}).fit(uacRect{right: size.width, bottom: size.height})
	return uacSize{max(2, frame.right-frame.left), max(2, frame.bottom-frame.top)}
}

func (size uacSize) fit(source uacRect) uacRect {
	width, height := source.right-source.left, source.bottom-source.top
	w := min(size.width, int32(int64(size.height)*int64(width)/int64(height)))
	h := min(size.height, int32(int64(size.width)*int64(height)/int64(width)))
	left, top := (size.width-w)/2, (size.height-h)/2
	return uacRect{left, top, left + w, top + h}
}

type uacPrompt struct {
	window  uintptr
	pid     uint32
	bounds  uacRect
	monitor uacRect
}

type uacDesktop struct {
	handle  uintptr
	session uint32
	consent string
}

func (desktop uacDesktop) prompt() uacPrompt {
	var active int32
	ok, _, _ := uacGetUserObjectInfo.Call(desktop.handle, 6 /* UOI_IO */, uintptr(unsafe.Pointer(&active)), 4, 0)
	if ok == 0 || active == 0 || desktop.session != windows.WTSGetActiveConsoleSessionId() {
		return uacPrompt{}
	}
	window, _, _ := uacGetForegroundWindow.Call()
	if window == 0 {
		return uacPrompt{}
	}
	prompt := uacPrompt{window: window}
	uacGetWindowProcess.Call(window, uintptr(unsafe.Pointer(&prompt.pid)))
	if !uacProcessIsSystem(prompt.pid) {
		return uacPrompt{}
	}
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, prompt.pid)
	if err != nil {
		return uacPrompt{}
	}
	defer windows.CloseHandle(process)
	var path [windows.MAX_PATH]uint16
	n := uint32(len(path))
	if windows.QueryFullProcessImageName(process, 0, &path[0], &n) != nil ||
		!strings.EqualFold(windows.UTF16ToString(path[:n]), desktop.consent) {
		return uacPrompt{}
	}
	ok, _, _ = uacGetWindowRect.Call(window, uintptr(unsafe.Pointer(&prompt.bounds)))
	if ok == 0 || prompt.bounds.right-prompt.bounds.left < 2 || prompt.bounds.bottom-prompt.bounds.top < 2 ||
		prompt.bounds.right-prompt.bounds.left > 8192 || prompt.bounds.bottom-prompt.bounds.top > 8192 {
		return uacPrompt{}
	}
	monitor, _, _ := uacMonitorFromWindow.Call(window, 2 /* MONITOR_DEFAULTTONEAREST */)
	var info struct {
		size          uint32
		monitor, work uacRect
		flags         uint32
	}
	info.size = uint32(unsafe.Sizeof(info))
	ok, _, _ = uacGetMonitorInfo.Call(monitor, uintptr(unsafe.Pointer(&info)))
	virtualLeft, virtualTop := uacMetric(76), uacMetric(77)
	prompt.monitor = uacMonitorBounds(prompt.bounds, info.monitor, ok != 0,
		uacRect{right: uacMetric(0), bottom: uacMetric(1)},
		uacRect{virtualLeft, virtualTop, virtualLeft + uacMetric(78), virtualTop + uacMetric(79)})
	return prompt
}

func uacMonitorBounds(window, nearest uacRect, hasNearest bool, primary, virtual uacRect) uacRect {
	contains := func(bounds uacRect) bool {
		return bounds.left <= window.left && bounds.top <= window.top &&
			bounds.right >= window.right && bounds.bottom >= window.bottom
	}
	if hasNearest && contains(nearest) {
		return nearest
	}
	if contains(primary) {
		return primary
	}
	if contains(virtual) {
		return virtual
	}
	// A monitor query can fail on the secure desktop. A verified dialog
	// still has usable bounds for capture and input.
	return window
}

func (prompt uacPrompt) placement(size uacSize) (source, dest uacRect) {
	monitor, window := prompt.monitor, prompt.bounds
	source = uacRect{max(monitor.left, window.left), max(monitor.top, window.top),
		min(monitor.right, window.right), min(monitor.bottom, window.bottom)}
	frame := size.fit(monitor)
	x := func(p int32) int32 {
		return frame.left + (p-monitor.left)*(frame.right-frame.left)/(monitor.right-monitor.left)
	}
	y := func(p int32) int32 {
		return frame.top + (p-monitor.top)*(frame.bottom-frame.top)/(monitor.bottom-monitor.top)
	}
	return source, uacRect{x(source.left), y(source.top), x(source.right), y(source.bottom)}
}

type uacBitmapInfo struct {
	size           uint32
	width, height  int32
	planes, bits   uint16
	compression    uint32
	sizeImage      uint32
	xPixelsPerM    int32
	yPixelsPerM    int32
	colorsUsed     uint32
	colorsRequired uint32
}

func copyUACFrame(source, target uintptr, pixels []byte, prompt uacPrompt, size uacSize) bool {
	clear(pixels)
	// Capture just the verified window. Its monitor determines placement,
	// while the secure desktop DC only has to read the dialog's pixels.
	src, dest := prompt.placement(size)
	if src.right-src.left != dest.right-dest.left || src.bottom-src.top != dest.bottom-dest.top {
		if previous, _, _ := uacSetStretchBltMode.Call(target, 4 /* HALFTONE */); previous != 0 {
			uacSetBrushOrg.Call(target, 0, 0, 0)
			defer uacSetStretchBltMode.Call(target, previous)
		}
	}
	ok, _, _ := uacStretchBlt.Call(target, uintptr(dest.left), uintptr(dest.top), uintptr(dest.right-dest.left),
		uintptr(dest.bottom-dest.top), source, uintptr(src.left), uintptr(src.top), uintptr(src.right-src.left),
		uintptr(src.bottom-src.top), 0x40CC0020 /* SRCCOPY | CAPTUREBLT */)
	flushed, _, _ := uacGdiFlush.Call()
	if ok == 0 || flushed == 0 {
		return false
	}
	for i := 0; i < len(pixels); i += 4 {
		if pixels[i]|pixels[i+1]|pixels[i+2] != 0 {
			return true
		}
	}
	return false
}

func (desktop uacDesktop) captureFrame(screen, dc uintptr, frame []byte, size uacSize, shown uacPrompt) (uacPrompt, byte) {
	deadline := time.Now().Add(1600 * time.Millisecond)
	if shown.window != 0 {
		deadline = time.Now().Add(250 * time.Millisecond)
	}
	status := byte(uacFrameNoPrompt)
	for {
		prompt := desktop.prompt()
		if shown.window != 0 && (shown.window != prompt.window || shown.pid != prompt.pid) {
			return uacPrompt{}, uacFrameEnded
		}
		if prompt.window != 0 {
			status = uacFrameUnavailable
			if copyUACFrame(screen, dc, frame, prompt, size) && desktop.prompt() == prompt {
				return prompt, uacFrameReady
			}
		}
		if time.Now().After(deadline) {
			return uacPrompt{}, status
		}
		time.Sleep(40 * time.Millisecond)
	}
}

func drawUACPointer(pixels []byte, size uacSize, x, y uint16) {
	width, height := int(size.width), int(size.height)
	px, py := int(x)*width/65536, int(y)*height/65536
	for dy := -7; dy <= 7; dy++ {
		for dx := -7; dx <= 7; dx++ {
			radius := dx*dx + dy*dy
			if radius > 49 || px+dx < 0 || px+dx >= width || py+dy < 0 || py+dy >= height {
				continue
			}
			shade := byte(255)
			if radius > 20 {
				shade = 0
			}
			i := ((py+dy)*width + px + dx) * 4
			pixels[i], pixels[i+1], pixels[i+2] = shade, shade, shade
		}
	}
}

type uacMouseInput struct {
	dx, dy            int32
	data, flags, time uint32
	extra             uintptr
}

type uacInput struct {
	kind  uint32
	mouse uacMouseInput
}

func uacMetric(index uintptr) int32 {
	value, _, _ := uacGetSystemMetrics.Call(index)
	return int32(value)
}

func (desktop uacDesktop) click(prompt uacPrompt, size uacSize, x, y uint16) {
	src, dest := prompt.placement(size)
	px, py := int32(x)*size.width/65536, int32(y)*size.height/65536
	if px < dest.left || px >= dest.right || py < dest.top || py >= dest.bottom {
		return
	}
	px = src.left + (px-dest.left)*(src.right-src.left)/(dest.right-dest.left)
	py = src.top + (py-dest.top)*(src.bottom-src.top)/(dest.bottom-dest.top)
	// WindowFromPoint takes a POINT by value on Windows x64.
	window, _, _ := uacWindowFromPoint.Call(uintptr(uint64(uint32(px)) | uint64(uint32(py))<<32))
	root, _, _ := uacGetAncestor.Call(window, 2 /* GA_ROOT */)
	if root != prompt.window || desktop.prompt() != prompt {
		return
	}
	left, top, width, height := uacMetric(76), uacMetric(77), uacMetric(78), uacMetric(79)
	if width <= 1 || height <= 1 || px < left || px >= left+width || py < top || py >= top+height {
		return
	}
	axis := func(pixel, origin, size int32) int32 {
		return int32((int64(pixel-origin)*65536 + 32768) / int64(size))
	}
	events := [...]uacInput{
		{mouse: uacMouseInput{dx: axis(px, left, width), dy: axis(py, top, height), flags: 0xC001}},
		{mouse: uacMouseInput{flags: 0x0002}},
		{mouse: uacMouseInput{flags: 0x0004}},
	}
	sent, _, _ := uacSendInput.Call(uintptr(len(events)), uintptr(unsafe.Pointer(&events[0])), unsafe.Sizeof(events[0]))
	if sent == 2 {
		uacSendInput.Call(1, uintptr(unsafe.Pointer(&events[2])), unsafe.Sizeof(events[0]))
	}
}

func runUACWorker(suffix, parent string) error {
	pid, err := strconv.ParseUint(parent, 10, 32)
	if err != nil || runtime.GOARCH != "amd64" || !localSystem(windows.GetCurrentProcessToken()) {
		return errors.New("invalid UAC worker identity")
	}
	var session uint32
	if windows.ProcessIdToSessionId(uint32(os.Getpid()), &session) != nil ||
		session == 0 || session != windows.WTSGetActiveConsoleSessionId() {
		return errors.New("invalid UAC worker session")
	}
	handle, err := windows.CreateFile(windows.StringToUTF16Ptr(uacPipePrefix+suffix),
		windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IDENTIFICATION, 0)
	if err != nil {
		return err
	}
	pipe := os.NewFile(uintptr(handle), "Desklink UAC worker")
	defer pipe.Close()
	var actualPID uint32
	if windows.GetNamedPipeServerProcessId(handle, &actualPID) != nil || actualPID != uint32(pid) {
		return errors.New("unexpected UAC pipe owner")
	}
	if err := pipe.SetReadDeadline(time.Now().Add(4 * time.Second)); err != nil {
		return err
	}
	var dimensions [8]byte
	if _, err := io.ReadFull(pipe, dimensions[:]); err != nil {
		return err
	}
	size := uacSize{int32(binary.LittleEndian.Uint32(dimensions[:4])), int32(binary.LittleEndian.Uint32(dimensions[4:]))}
	if size.width < 2 || size.height < 2 || size.width > uacMaxDimension || size.height > uacMaxDimension {
		return errors.New("invalid UAC capture dimensions")
	}
	runtime.LockOSThread()
	// This thread remains attached to Winlogon until the worker exits.
	uacDPIContext.Call(^uintptr(3)) // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
	desktopHandle, _, _ := uacGetThreadDesktop.Call(uintptr(windows.GetCurrentThreadId()))
	var name [32]uint16
	ok, _, _ := uacGetUserObjectInfo.Call(desktopHandle, 2 /* UOI_NAME */, uintptr(unsafe.Pointer(&name[0])), unsafe.Sizeof(name), 0)
	if ok == 0 || !strings.EqualFold(windows.UTF16ToString(name[:]), "Winlogon") {
		return errors.New("worker is outside the Winlogon desktop")
	}
	systemDir, err := windows.GetSystemDirectory()
	if err != nil {
		return err
	}
	desktop := uacDesktop{desktopHandle, session, filepath.Join(systemDir, "consent.exe")}
	screen, _, _ := uacGetDC.Call(0)
	if screen == 0 {
		return errors.New("cannot open secure desktop DC")
	}
	defer uacReleaseDC.Call(0, screen)
	target, _, _ := uacCreateDC.Call(screen)
	if target == 0 {
		return errors.New("cannot create UAC capture DC")
	}
	defer uacDeleteDC.Call(target)
	info := uacBitmapInfo{size: 40, width: size.width, height: -size.height, planes: 1, bits: 32}
	var pixels *byte
	bitmap, _, _ := uacCreateBitmap.Call(target, uintptr(unsafe.Pointer(&info)), 0, uintptr(unsafe.Pointer(&pixels)), 0, 0)
	if bitmap == 0 || pixels == nil {
		return errors.New("cannot create UAC frame buffer")
	}
	defer uacDeleteObject.Call(bitmap)
	previous, _, _ := uacSelectBitmap.Call(target, bitmap)
	if previous == 0 || previous == ^uintptr(0) {
		return errors.New("cannot select UAC frame buffer")
	}
	defer uacSelectBitmap.Call(target, previous)
	frame := unsafe.Slice(pixels, size.width*size.height*4)

	var request [5]byte
	var shown uacPrompt
	for {
		if err := pipe.SetDeadline(time.Now().Add(4 * time.Second)); err != nil {
			return err
		}
		if _, err := io.ReadFull(pipe, request[:]); err != nil {
			return err
		}
		switch request[0] {
		case uacFrame, uacFramePointer:
			prompt, status := desktop.captureFrame(screen, target, frame, size, shown)
			if _, err := pipe.Write([]byte{status}); err != nil {
				return err
			}
			if status != uacFrameReady {
				return nil
			}
			if request[0] == uacFramePointer {
				drawUACPointer(frame, size, binary.LittleEndian.Uint16(request[1:]), binary.LittleEndian.Uint16(request[3:]))
			}
			if _, err := pipe.Write(frame); err != nil {
				return err
			}
			shown = prompt
		case uacClick:
			if prompt := desktop.prompt(); prompt.window != 0 && prompt == shown {
				desktop.click(prompt, size, binary.LittleEndian.Uint16(request[1:]), binary.LittleEndian.Uint16(request[3:]))
			}
		default:
			return errors.New("unknown UAC worker command")
		}
	}
}
