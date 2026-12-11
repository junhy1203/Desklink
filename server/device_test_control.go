package main

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

// The controller is reachable only through the existing local authenticated
// desktop manager. A test remains bound to a single approved video session.
type deviceTestControl struct {
	mu     sync.Mutex
	target *deviceTestTarget
}

type deviceTestTarget struct {
	id      string
	ctx     context.Context
	channel *webrtc.DataChannel
	trace   *videoDiagnostics
	run     string
	started time.Time
	expires time.Time
	ackRTT  *float64
}

type deviceTestRequest struct {
	Session        string
	Run            string
	Seconds        int
	PlayoutDelayMs *int
	FPS            *int
	Mbps           *int
	Preset         *int
}

type deviceTestCommand struct {
	Run            string `json:"desklinkTest"`
	Seconds        int    `json:"seconds"`
	PlayoutDelayMs *int   `json:"playoutDelayMs,omitempty"`
	FPS            *int   `json:"fps,omitempty"`
	Mbps           *int   `json:"mbps,omitempty"`
	Preset         *int   `json:"preset,omitempty"`
}

func (c *deviceTestControl) attach(ctx context.Context, channel *webrtc.DataChannel, trace *videoDiagnostics) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if ctx.Err() == nil && (c.target == nil || c.target.ctx.Err() != nil) {
		c.target = &deviceTestTarget{id: trace.session, ctx: ctx, channel: channel, trace: trace}
	}
}

func (c *deviceTestControl) acknowledge(channel *webrtc.DataChannel, run string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := c.target
	if t == nil || t.ctx.Err() != nil || t.channel != channel || t.run != run || t.ackRTT != nil || time.Now().After(t.expires) {
		return
	}
	rtt := float64(time.Since(t.started).Microseconds()) / 1000
	t.ackRTT = &rtt
	t.trace.write("device-test-ack", map[string]any{"run": run, "roundTripMs": rtt})
}

func (c *deviceTestControl) command(action string, req deviceTestRequest) (any, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := c.target
	if t == nil || t.ctx.Err() != nil || t.channel.ReadyState() != webrtc.DataChannelStateOpen {
		if action == "device-test-status" {
			return map[string]bool{"ready": false}, nil
		}
		return nil, errors.New("no approved controller connected")
	}
	now := time.Now()
	if action != "device-test-status" {
		if req.Session != t.id {
			return nil, errors.New("session changed; select the current session")
		}
		cmd := deviceTestCommand{Run: t.run}
		if action == "device-test-start" {
			if now.Before(t.expires) {
				return nil, errors.New("a device test is already running")
			}
			if req.Seconds < 5 || req.Seconds > 120 {
				return nil, errors.New("test duration must be 5–120 seconds")
			}
			if ms := req.PlayoutDelayMs; ms != nil && (*ms < 0 || *ms > 200 || *ms%10 != 0) {
				return nil, errors.New("playout limit must be 0–200 ms in 10 ms increments")
			}
			if (req.FPS != nil && (*req.FPS < 15 || *req.FPS > 120)) ||
				(req.Mbps != nil && (*req.Mbps < 1 || *req.Mbps > 500)) ||
				(req.Preset != nil && (*req.Preset < 1 || *req.Preset > 3)) {
				return nil, errors.New("invalid test video settings")
			}
			cmd = deviceTestCommand{Run: secret(12), Seconds: req.Seconds, PlayoutDelayMs: req.PlayoutDelayMs,
				FPS: req.FPS, Mbps: req.Mbps, Preset: req.Preset}
		} else if !now.Before(t.expires) || req.Run != t.run {
			return nil, errors.New("the selected test is no longer running")
		}
		wire, err := json.Marshal(cmd)
		if err != nil {
			return nil, err
		}
		if err := t.channel.SendText(string(wire)); err != nil {
			return nil, err
		}
		if cmd.Seconds > 0 {
			t.run, t.started, t.expires, t.ackRTT = cmd.Run, now, now.Add(time.Duration(cmd.Seconds)*time.Second), nil
			t.trace.write("device-test-start", cmd)
		} else {
			t.expires = now
			t.trace.write("device-test-stop", cmd)
		}
	}
	return map[string]any{"ready": true, "session": t.id, "run": t.run, "testing": now.Before(t.expires), "ackRoundTripMs": t.ackRTT}, nil
}
