package main

import (
	"testing"

	"golang.org/x/sys/windows"
)

func TestStreamingHostPriorityStaysRaisedUntilLastViewer(t *testing.T) {
	host := windows.CurrentProcess()
	initial, err := windows.GetPriorityClass(host)
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetPriorityClass(host, windows.NORMAL_PRIORITY_CLASS); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := windows.SetPriorityClass(host, initial); err != nil {
			t.Error(err)
		}
	})
	first, releaseFirst := beginStreamingHostPriority()
	if first != windows.ABOVE_NORMAL_PRIORITY_CLASS {
		releaseFirst()
		t.Fatalf("first viewer got priority class %#x", first)
	}
	second, releaseSecond := beginStreamingHostPriority()
	releaseFirst()
	remaining, err := windows.GetPriorityClass(host)
	releaseSecond()
	if err != nil || second != first || remaining != first {
		t.Fatalf("priority changed while a viewer remained: class %#x, remaining %#x, err %v", second, remaining, err)
	}
	if final, err := windows.GetPriorityClass(host); err != nil || final != windows.NORMAL_PRIORITY_CLASS {
		t.Fatalf("idle priority was not restored: class %#x, err %v", final, err)
	}
}
