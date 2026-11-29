// Synthetic monitor and input sink for Android emulator integration tests.
// It never reads the desktop or injects input into Windows.
package main

import (
	"fmt"
	"io"
	"os"
)

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "--outputs":
			fmt.Println("fixture 1 1 1280 720 1 0")
		case "--vdd-status":
			fmt.Println(0)
		default:
			os.Exit(2)
		}
		return
	}
	file, err := os.OpenFile(os.Getenv("DESK_TEST_TOUCH_LOG"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		os.Exit(1)
	}
	defer file.Close()
	var packet [16]byte
	for {
		if _, err := io.ReadFull(os.Stdin, packet[:]); err != nil {
			return
		}
		if packet[1] == 8 {
			switch packet[2] % 4 {
			case 0:
				fmt.Fprintln(file, "TOUCH_DOWN")
				fmt.Println("touch-injected")
			case 2:
				fmt.Fprintln(file, "TOUCH_UP")
			}
		}
	}
}
