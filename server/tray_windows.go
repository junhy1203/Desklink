package main

import (
	"log"
	"runtime"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	trayWindowName    = "Desklink.Host.Tray"
	trayShowDashboard = 0x8002
	trayMessage       = 0x8001
	trayOpen          = 1001
	trayToggle        = 1002
	trayConfig        = 1003
	trayExit          = 1004
)

type trayPoint struct{ x, y int32 }

type trayWindowClass struct {
	size, style                        uint32
	callback                           uintptr
	classExtra, windowExtra            int32
	instance, icon, cursor, background uintptr
	menu, name                         *uint16
	smallIcon                          uintptr
}

type trayNotification struct {
	size                uint32
	window              uintptr
	id, flags, callback uint32
	icon                uintptr
	tip                 [128]uint16
	state, stateMask    uint32
	info                [256]uint16
	timeout             uint32
	infoTitle           [64]uint16
	infoFlags           uint32
	guid                windows.GUID
	balloonIcon         uintptr
}

func trayUTF16(value string) []uint16 {
	out, _ := windows.UTF16FromString(value)
	return out
}

func trayIcon(create *windows.LazyProc) uintptr {
	const size = 32
	var mask [size * 4]byte
	var pixels [size * size * 4]byte
	for y := range size {
		for x := range size {
			idx := ((size-1-y)*size + x) * 4
			dx, dy := max(0, max(7-x, x-24)), max(0, max(7-y, y-24))
			if dx*dx+dy*dy > 58 {
				mask[(size-1-y)*4+x/8] |= 128 >> (x % 8)
				continue
			}
			pixels[idx], pixels[idx+1], pixels[idx+2], pixels[idx+3] = 0xed, 0x79, 0x26, 0xff
			screen := x >= 7 && x <= 24 && y >= 9 && y <= 20 &&
				(x <= 8 || x >= 23 || y <= 10 || y >= 19)
			base := (y == 24 && x >= 12 && x <= 19) || (x == 15 && y >= 20 && y <= 24)
			if screen || base {
				pixels[idx], pixels[idx+1], pixels[idx+2] = 255, 255, 255
			}
		}
	}
	icon, _, _ := create.Call(0, size, size, 1, 32, uintptr(unsafe.Pointer(&mask[0])), uintptr(unsafe.Pointer(&pixels[0])))
	return icon
}

func runTray(p *profile, dashboard *dashboardProcess) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	user := windows.NewLazySystemDLL("user32.dll")
	notify := windows.NewLazySystemDLL("shell32.dll").NewProc("Shell_NotifyIconW")
	proc := user.NewProc
	postMessage := proc("PostMessageW")
	module := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetModuleHandleW")
	instance, _, _ := module.Call(0)
	class, _ := windows.UTF16PtrFromString(trayWindowName)
	recreated, _, _ := proc("RegisterWindowMessageW").Call(uintptr(unsafe.Pointer(&trayUTF16("TaskbarCreated")[0])))
	icon := trayIcon(proc("CreateIcon"))
	if icon == 0 {
		icon, _, _ = proc("LoadIconW").Call(0, 32512)
	} else {
		defer proc("DestroyIcon").Call(icon)
	}
	n := trayNotification{id: 1, flags: 1 | 2 | 4, callback: trayMessage, icon: icon}
	n.size = uint32(unsafe.Sizeof(n))
	sendNotify := func(action uintptr) {
		notify.Call(action, uintptr(unsafe.Pointer(&n)))
	}
	open := func(settings bool) {
		if err := dashboard.show(settings); err != nil {
			log.Printf("호스트 창 열기 실패: %v", err)
		}
	}
	label := "Desklink"
	if windows.GetCurrentProcessToken().IsElevated() {
		label = "Desklink (관리자)"
	}
	tip := func() string {
		p.a.Lock()
		defer p.a.Unlock()
		switch {
		case p.a.paused:
			return label + " · 호스트 중지됨"
		case p.a.decision != nil:
			return label + " · 원격 연결 요청"
		case p.a.active:
			return label + " · 원격 세션 연결 중"
		default:
			return label + " · 호스트 실행 중"
		}
	}
	setTip := func() {
		clear(n.tip[:])
		copy(n.tip[:], trayUTF16(tip()))
	}
	var pendingID string
	menu := func(window uintptr) uintptr {
		h, _, _ := proc("CreatePopupMenu").Call()
		if h == 0 {
			return 0
		}
		defer proc("DestroyMenu").Call(h)
		add := func(flags, id uintptr, label string) {
			value := trayUTF16(label)
			proc("AppendMenuW").Call(h, flags, id, uintptr(unsafe.Pointer(&value[0])))
		}
		add(0x3, 0, tip())
		add(0x800, 0, "")
		add(0, trayOpen, "프로그램 창 열기")
		p.a.Lock()
		paused := p.a.paused
		p.a.Unlock()
		toggle := "호스트 중지"
		if paused {
			toggle = "호스트 시작"
		}
		add(0, trayToggle, toggle)
		add(0, trayConfig, "설정")
		add(0x800, 0, "")
		add(0, trayExit, "종료")
		var point trayPoint
		proc("GetCursorPos").Call(uintptr(unsafe.Pointer(&point)))
		proc("SetForegroundWindow").Call(window)
		choice, _, _ := proc("TrackPopupMenu").Call(h, 0x100|2, uintptr(point.x), uintptr(point.y), 0, window, 0)
		postMessage.Call(window, 0, 0, 0)
		return choice
	}
	callback := syscall.NewCallback(func(window uintptr, message uint32, wParam, lParam uintptr) uintptr {
		switch {
		case message == trayShowDashboard:
			open(false)
			return 0
		case message == trayMessage:
			switch lParam {
			case 0x203, 0x405:
				open(false)
			case 0x205:
				switch menu(window) {
				case trayOpen:
					open(false)
				case trayConfig:
					open(true)
				case trayToggle:
					p.Lock()
					prefs := p.preferences
					prefs.Paused = !prefs.Paused
					if err := p.savePreferences(prefs); err != nil {
						log.Printf("호스트 상태 저장 실패: %v", err)
					} else {
						p.setRunning(!prefs.Paused, false)
						log.Print(tip())
					}
					p.Unlock()
				case trayExit:
					p.a.command("stop")
					p.cancel()
				}
			}
			return 0
		case message == 0x113:
			n.flags = 4
			setTip()
			p.a.Lock()
			id := p.a.id
			pending := p.a.decision != nil
			p.a.Unlock()
			if pending && id != pendingID {
				pendingID = id
				n.flags |= 16
				copy(n.infoTitle[:], trayUTF16("Desklink 원격 연결 요청"))
				copy(n.info[:], trayUTF16("요청을 확인하려면 Desklink 호스트 창을 여세요."))
				n.infoFlags = 1
			}
			sendNotify(1)
			return 0
		case message == uint32(recreated):
			n.flags = 1 | 2 | 4
			setTip()
			sendNotify(0)
			return 0
		case message == 2:
			sendNotify(2)
			proc("PostQuitMessage").Call(0)
			return 0
		}
		ret, _, _ := proc("DefWindowProcW").Call(window, uintptr(message), wParam, lParam)
		return ret
	})
	wc := trayWindowClass{callback: callback, instance: instance, name: class}
	wc.size = uint32(unsafe.Sizeof(wc))
	registered, _, err := proc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&wc)))
	if registered == 0 {
		log.Printf("Desklink 트레이 등록 실패: %v", err)
		return
	}
	window, _, err := proc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(class)), 0,
		0, 0, 0, 0, 0, 0, instance, 0)
	if window == 0 {
		log.Printf("Desklink 트레이 창 생성 실패: %v", err)
		return
	}
	n.window = window
	setTip()
	sendNotify(0)
	proc("SetTimer").Call(window, 1, uintptr(time.Second.Milliseconds()), 0)
	go func() {
		<-p.ctx.Done()
		postMessage.Call(window, 0x10, 0, 0)
	}()
	var msg [48]byte
	for {
		v, _, _ := proc("GetMessageW").Call(uintptr(unsafe.Pointer(&msg[0])), 0, 0, 0)
		if int32(v) <= 0 {
			return
		}
		proc("TranslateMessage").Call(uintptr(unsafe.Pointer(&msg[0])))
		proc("DispatchMessageW").Call(uintptr(unsafe.Pointer(&msg[0])))
	}
}
