package main

import (
	"log"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const processPowerThrottling = 4 // PROCESS_INFORMATION_CLASS.

var setProcessInformation = windows.NewLazySystemDLL("kernel32.dll").NewProc("SetProcessInformation")

var streamingHostPriority struct {
	sync.Mutex
	viewers  int
	previous uint32
}

// RTP encryption, IOCP completion and video pacing use different runtime
// threads. Give them the same boost while any viewer is streaming.
func beginStreamingHostPriority() (uint32, func()) {
	p := &streamingHostPriority
	p.Lock()
	defer p.Unlock()
	host := windows.CurrentProcess()
	priority, err := windows.GetPriorityClass(host)
	if p.viewers == 0 && err == nil {
		switch priority {
		case windows.IDLE_PRIORITY_CLASS, windows.BELOW_NORMAL_PRIORITY_CLASS, windows.NORMAL_PRIORITY_CLASS:
			if err := windows.SetPriorityClass(host, windows.ABOVE_NORMAL_PRIORITY_CLASS); err == nil {
				p.previous = priority
				priority = windows.ABOVE_NORMAL_PRIORITY_CLASS
			} else {
				log.Printf("host streaming priority unavailable: %v", err)
			}
		}
	}
	p.viewers++
	return priority, endStreamingHostPriority
}

func endStreamingHostPriority() {
	p := &streamingHostPriority
	p.Lock()
	defer p.Unlock()
	p.viewers--
	if p.viewers != 0 || p.previous == 0 {
		return
	}
	previous := p.previous
	p.previous = 0
	host := windows.CurrentProcess()
	if priority, err := windows.GetPriorityClass(host); err == nil && priority == windows.ABOVE_NORMAL_PRIORITY_CLASS {
		if err := windows.SetPriorityClass(host, previous); err != nil {
			log.Printf("restore host CPU priority: %v", err)
		}
	}
}

func streamingProcessAttrs() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.NORMAL_PRIORITY_CLASS}
}

func setStreamingHighQoS(process windows.Handle) error {
	if err := setProcessInformation.Find(); err != nil {
		return err
	}
	// PROCESS_POWER_THROTTLING_STATE v1. Control execution speed and explicitly
	// clear its throttling bit so background video stays in HighQoS.
	state := [3]uint32{1, 1, 0}
	ok, _, err := setProcessInformation.Call(uintptr(process), processPowerThrottling,
		uintptr(unsafe.Pointer(&state)), unsafe.Sizeof(state))
	if ok == 0 {
		return err
	}
	return nil
}

func configureStreamingChild(pid int) {
	process, err := windows.OpenProcess(windows.PROCESS_SET_INFORMATION, false, uint32(pid))
	if err != nil {
		log.Printf("streaming process priority: %v", err)
		return
	}
	defer windows.CloseHandle(process)
	if err := setStreamingHighQoS(process); err != nil {
		log.Printf("streaming process HighQoS unavailable: %v", err)
	}
}
