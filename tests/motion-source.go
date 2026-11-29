// Command motion-source replaces only Windows capture during the high-motion
// benchmark. Build this test fixture separately and pass it as the FFmpeg path.
package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"syscall"
)

func main() {
	args := os.Args[1:]
	source := regexp.MustCompile(`^gfxcapture=.*:max_framerate=(\d+):.*:width=(\d+):height=(\d+):`)
	synthetic := false
	for i, arg := range args {
		if m := source.FindStringSubmatch(arg); m != nil {
			scene := fmt.Sprintf("testsrc2=s=%sx%s:r=%s,noise=alls=60:allf=t+u", m[2], m[3], m[1])
			args[i] = scene
			// Pace synthetic capture at the monitor frame rate.
			n := i - 3
			args = append(append(append([]string{}, args[:n]...), "-re"), args[n:]...)
			synthetic = true
			break
		}
	}
	if !synthetic {
		fmt.Fprintln(os.Stderr, "benchmark requires a synthetic capture source")
		os.Exit(2)
	}
	cmd := exec.Command(os.Getenv("DESK_REAL_FFMPEG"), args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	cmd.Stdin = os.Stdin
	// Give the child its own pipe. If the fixture process is terminated before
	// it joins the host's Windows job, the child still sees a broken pipe.
	cmd.Stdout = struct{ io.Writer }{os.Stdout}
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
