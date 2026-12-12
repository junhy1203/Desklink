package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

// Only the primary, approved account session gets this capability. Never
// forward a viewer request to the loopback manager or expose its token.
type viewerSettingsKey struct{}

type viewerSettings struct {
	profile   *profile
	viewer    account
	lastPower time.Time
}

// Caller holds p.Lock at session admission.
func (p *profile) withViewerSettings(ctx context.Context, v account, req offer) context.Context {
	if req.ViewOnly || req.SharedInput || !p.preferences.Access.HostChanges || v.ID == "" {
		return ctx
	}
	return context.WithValue(ctx, viewerSettingsKey{}, &viewerSettings{profile: p, viewer: v})
}

func (s *viewerSettings) handle(ctx context.Context, req toolRequest) (string, error) {
	denied := errors.New("이 세션에서는 호스트 설정을 변경할 수 없습니다.")
	if s == nil || req.Action != "host-settings" || len(req.Text) > 64 {
		return "", denied
	}
	p := s.profile
	p.Lock()
	defer p.Unlock()
	// Revocation takes effect even while the data channel is open.
	if ctx.Err() != nil || p.preferences.Paused || !p.preferences.Access.HostChanges {
		return "", denied
	}
	linked := false
	for _, v := range p.accounts {
		if v.ID == s.viewer.ID && v.Secret == s.viewer.Secret && v.Email == s.viewer.Email {
			linked = true
			break
		}
	}
	if !linked {
		return "", denied
	}
	if req.Text != "read" {
		name, value, _ := strings.Cut(req.Text, ":")
		if name == "power-settings" {
			if time.Since(s.lastPower) < 2*time.Second {
				return "", errors.New("잠시 후 다시 시도하세요.")
			}
			s.lastPower = time.Now()
		}
		if _, err := p.changeHostSetting(name, value); err != nil {
			return "", err
		}
	}
	data, err := json.Marshal(map[string]any{
		"startup": startupEnabled(), "theme": p.preferences.Theme,
		"relayEnabled": p.preferences.Relay, "relay": p.relay.state(),
	})
	return string(data), err
}

// Caller holds p.Lock. This is the full allowlist for remote settings.
// Account, access, update and lifecycle operations remain local.
func (p *profile) changeHostSetting(name, value string) (int, error) {
	prefs := p.preferences
	switch name {
	case "theme":
		if value != "system" && value != "light" && value != "dark" {
			return http.StatusBadRequest, errors.New("화면 테마가 올바르지 않습니다.")
		}
		prefs.Theme = value
	case "host-relay":
		if value != "on" && value != "off" && value != "retry" {
			return http.StatusBadRequest, errors.New("중계 설정이 올바르지 않습니다.")
		}
		if value != "retry" {
			prefs.Relay = value == "on"
		}
	case "startup":
		if (value != "on" && value != "off") || setStartup(value == "on") != nil {
			return http.StatusInternalServerError, errors.New("Windows 시작 설정을 변경할 수 없습니다.")
		}
		return 0, nil
	case "power-settings":
		if value != "" || openWindowsPowerSettings() != nil {
			return http.StatusInternalServerError, errors.New("Windows 전원 설정을 열 수 없습니다.")
		}
		return 0, nil
	default:
		return http.StatusBadRequest, errors.New("지원하지 않는 호스트 설정입니다.")
	}
	if prefs != p.preferences {
		if err := p.savePreferences(prefs); err != nil {
			return http.StatusInternalServerError, errors.New("호스트 설정을 저장할 수 없습니다.")
		}
	}
	if name == "host-relay" {
		if !prefs.Relay {
			if p.relayUsers == 0 {
				p.relay.stop()
			}
		} else if !prefs.Paused {
			p.relay.start(p.ctx)
		}
	}
	return 0, nil
}

// Disabling the relay immediately excludes it from new offers. Keep existing
// allocations until all sessions that advertised this candidate have ended.
func (p *profile) acquireSessionRelay() *hostRelayRun {
	p.Lock()
	defer p.Unlock()
	if p.preferences.Relay {
		if relay, ok := p.relay.candidate(); ok {
			p.relayUsers++
			return relay
		}
	}
	return nil
}

func (p *profile) releaseSessionRelay() {
	p.Lock()
	defer p.Unlock()
	p.relayUsers--
	if p.relayUsers == 0 && !p.preferences.Relay {
		p.relay.stop()
	}
}
