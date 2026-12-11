// This fixture forwards display discovery and simulates a Windows input
// desktop switch without locking the test computer.
package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"time"
)

func main() {
	if len(os.Args) > 1 {
		cmd := exec.Command(os.Getenv("DESK_REAL_INPUT"), os.Args[1:]...)
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		if err := cmd.Run(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	ready := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		var packet [16]byte
		for {
			if _, err := io.ReadFull(os.Stdin, packet[:]); err != nil {
				return
			}
			if packet[1] == 12 {
				select {
				case <-ready:
				default:
					close(ready)
				}
			}
		}
	}()
	select {
	case <-ready:
	case <-done:
		return
	}
	time.Sleep(2 * time.Second)
	fmt.Println("input-desktop-blocked")
	time.Sleep(3 * time.Second)
	fmt.Println("input-desktop-ready")
	<-done
}
