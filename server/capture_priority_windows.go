package main

import (
	"context"
	"fmt"
	"log"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const gpuPriorityHigh = 4 // D3DKMT_SCHEDULINGPRIORITYCLASS_HIGH.

var d3dKernel = windows.NewLazySystemDLL("gdi32.dll")
var setGPUSchedulingPriority = d3dKernel.NewProc("D3DKMTSetProcessSchedulingPriorityClass")
var getGPUSchedulingPriority = d3dKernel.NewProc("D3DKMTGetProcessSchedulingPriorityClass")

func prioritizeCapture(ctx context.Context, pid int) {
	process, err := windows.OpenProcess(windows.PROCESS_SET_INFORMATION|windows.PROCESS_QUERY_INFORMATION, false, uint32(pid))
	if err != nil {
		log.Printf("capture priority: %v", err)
		return
	}
	defer windows.CloseHandle(process)
	// The FFmpeg or WGC helper creates its D3D device after the process starts.
	// Keep the original process handle while waiting for its device to appear.
	ticker := time.NewTicker(125 * time.Millisecond)
	defer ticker.Stop()
	for attempt := 0; ; attempt++ {
		err := setCaptureGPUHigh(process)
		if err == nil {
			log.Print("capture GPU scheduling priority: high")
			return
		}
		if attempt == 23 || err != (gpuPriorityStatus(0xc000000d)) {
			log.Printf("capture GPU high priority unavailable: %v", err)
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

type gpuPriorityStatus uint32

func (status gpuPriorityStatus) Error() string { return fmt.Sprintf("NTSTATUS 0x%08x", uint32(status)) }

func setCaptureGPUHigh(process windows.Handle) error {
	if err := setGPUSchedulingPriority.Find(); err != nil {
		return err
	}
	status, _, _ := setGPUSchedulingPriority.Call(uintptr(process), gpuPriorityHigh)
	if uint32(status) != 0 {
		return gpuPriorityStatus(status)
	}
	if getGPUSchedulingPriority.Find() == nil {
		var priority uint32
		status, _, _ := getGPUSchedulingPriority.Call(uintptr(process), uintptr(unsafe.Pointer(&priority)))
		if uint32(status) == 0 && priority != gpuPriorityHigh {
			return fmt.Errorf("driver retained scheduling class %d", priority)
		}
	}
	return nil
}
