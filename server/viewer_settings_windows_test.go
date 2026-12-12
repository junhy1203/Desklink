package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLegacyQualityCapIsIgnored(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "host-settings.json"), []byte(`{"quality":"economy","theme":"dark"}`), 0600); err != nil {
		t.Fatal(err)
	}
	p := &profile{path: filepath.Join(dir, "accounts")}
	if err := p.readPreferences(); err != nil || p.preferences != (hostPreferences{Theme: "dark"}) {
		t.Fatalf("unexpected preferences: %+v (%v)", p.preferences, err)
	}
}

func TestViewerSettingsAuthorization(t *testing.T) {
	v := account{ID: "viewer-id", Email: "private@example.invalid", Secret: "private-secret"}
	p := &profile{path: filepath.Join(t.TempDir(), "accounts"), accounts: []account{v}}
	grant := func(req offer) *viewerSettings {
		ctx := p.withViewerSettings(context.Background(), v, req)
		settings, _ := ctx.Value(viewerSettingsKey{}).(*viewerSettings)
		return settings
	}
	if grant(offer{}) != nil || toolAllowed(sessionAccess{}, "host-settings") {
		t.Fatal("settings enabled without local permission")
	}
	p.preferences.Access.HostChanges = true
	if grant(offer{ViewOnly: true}) != nil || grant(offer{SharedInput: true}) != nil {
		t.Fatal("secondary session received persistent settings")
	}
	settings := grant(offer{})
	request := func(text string) (string, error) {
		return settings.handle(context.Background(), toolRequest{Action: "host-settings", Text: text})
	}
	for _, bad := range []string{"host-change-access:on", "clipboard-access:on", "update", "quit", "remove", "quality:balanced", "quality:economy", "quality:invalid", "theme:other", "host-relay:bad", "startup:bad", "power-settings:bad"} {
		if _, err := request(bad); err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
	for _, text := range []string{"read", "theme:dark"} {
		raw, err := request(text)
		var result map[string]any
		if err != nil || json.Unmarshal([]byte(raw), &result) != nil || len(result) != 4 ||
			strings.Contains(raw, "private") || result["quality"] != nil || result["theme"] != p.preferences.Theme {
			t.Fatalf("%s: %q %v", text, raw, err)
		}
	}
	reloaded := &profile{path: p.path}
	if err := reloaded.readPreferences(); err != nil || reloaded.preferences.Theme != "dark" {
		t.Fatal("preferences not persisted", err)
	}
	p.preferences.Access.HostChanges = false
	if _, err := request("theme:light"); err == nil {
		t.Fatal("stale grant survived revocation")
	}
	p.preferences.Access.HostChanges = true
	p.accounts = nil
	if _, err := request("theme:light"); err == nil || p.preferences.Theme != "dark" {
		t.Fatal("removed account retained settings access")
	}
}

func TestViewerSettingsRelayDrainsBeforeStop(t *testing.T) {
	p := &profile{path: filepath.Join(t.TempDir(), "accounts"), relayUsers: 2}
	p.preferences.Relay = true
	p.relay.status = hostRelayState{State: "available"}
	if _, err := p.changeHostSetting("host-relay", "off"); err != nil || p.preferences.Relay {
		t.Fatal("could not disable relay", err)
	}
	p.releaseSessionRelay()
	if p.relay.state().State != "available" {
		t.Fatal("stopped a relay in use")
	}
	p.releaseSessionRelay()
	if p.relay.state().State != "" {
		t.Fatal("relay still active after last session ended")
	}
}
