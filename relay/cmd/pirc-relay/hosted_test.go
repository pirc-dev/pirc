//go:build hosted

package main

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"pirc.dev/relay/internal/hosted"
)

func TestCheckOrigin(t *testing.T) {
	for _, s := range []string{"wss://relay.example", "ws://10.0.0.5:8443", "wss://[fd00::1]:8443"} {
		if err := checkOrigin(s); err != nil {
			t.Errorf("%q: %v", s, err)
		}
	}
	for _, s := range []string{"", "https://relay.example", "relay.example", "wss://relay.example/", "wss://relay.example/v1alpha2", "wss://u@relay.example", "wss://relay.example?a", "wss://"} {
		if err := checkOrigin(s); err == nil {
			t.Errorf("%q: accepted", s)
		}
	}
}

func TestServeHostedRegistered(t *testing.T) {
	if extraCommands["serve-hosted"] == nil {
		t.Error("no serve-hosted")
	}
}

func TestInviteCommands(t *testing.T) {
	dir := t.TempDir()
	if err := signUpsHosted([]string{"--data-dir", dir, "open"}); err == nil {
		t.Fatal("a directory with no hosted.db taken")
	}
	s, err := hosted.OpenStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	if err := signUpsHosted([]string{"--data-dir", dir, "open"}); err != nil {
		t.Fatal(err)
	}
	if err := signUpsHosted([]string{"--data-dir", dir, "often"}); err == nil {
		t.Error("an unknown mode taken")
	}
	if err := inviteHosted([]string{"--data-dir", dir, "--review", "--uses", "20", "--days", "90", "--note", "App Review"}); err != nil {
		t.Fatal(err)
	}
	if err := invitesHosted([]string{"--data-dir", dir}); err != nil {
		t.Fatal(err)
	}
	s, _ = hosted.OpenStore(dir)
	defer s.Close()
	if m, _ := s.SignUps(); m != hosted.SignUpsOpen {
		t.Errorf("mode %q", m)
	}
	is, _ := s.Invites()
	if len(is) != 1 || !is[0].Review || is[0].UsesLeft != 20 || is[0].Note != "App Review" || is[0].Expires.Before(time.Now().Add(89*24*time.Hour)) {
		t.Fatalf("invites %+v", is)
	}
	id := fmt.Sprintf("%x", is[0].CodeHash[:3])
	for _, bad := range [][]string{
		{"--extend", id},
		{"--until", "2099-01-01"},
		{"--extend", id, "--until", "2099-01-01", "--days", "3"},
		{"--extend", id, "--until", "1 Jan"},
		{"--extend", id, "--until", "2000-01-01"},
		{"--extend", id, "--days", "-1"},
		{"--extend", id, "--revoke", id, "--days", "3"},
		{"--extend", "abc", "--days", "3"},
	} {
		if err := invitesHosted(append([]string{"--data-dir", dir}, bad...)); err == nil {
			t.Errorf("%q taken", bad)
		}
	}
	if err := invitesHosted([]string{"--data-dir", dir, "--extend", id, "--until", "2099-03-04"}); err != nil {
		t.Fatal(err)
	}
	if is, _ := s.Invites(); len(is) != 1 || !is[0].Expires.Equal(time.Date(2099, 3, 4, 23, 59, 59, 999e6, time.UTC)) || is[0].UsesLeft != 20 {
		t.Fatalf("not extended to 2099-03-04: %+v", is)
	}
	if err := invitesHosted([]string{"--data-dir", dir, "--extend", id, "--days", "3"}); err != nil {
		t.Fatal(err)
	}
	if is, _ := s.Invites(); len(is) != 1 || is[0].Expires.After(time.Now().Add(3*24*time.Hour)) || is[0].Expires.Before(time.Now().Add(71*time.Hour)) {
		t.Fatalf("not extended by 3 days: %+v", is)
	}
	if err := invitesHosted([]string{"--data-dir", dir, "--revoke", id}); err != nil {
		t.Fatal(err)
	}
	if is, _ := s.Invites(); len(is) != 0 {
		t.Errorf("not revoked: %+v", is)
	}
}

func TestParseSharedAddrs(t *testing.T) {
	if got, err := parseSharedAddrs(" 10.70.5.10, ,10.0.0.1"); err != nil || len(got) != 2 || got[0] != "10.70.5.10" {
		t.Errorf("%v %v", got, err)
	}
	for _, bad := range []string{"10.70.5", "::1", "relay.example"} {
		if _, err := parseSharedAddrs(bad); err == nil {
			t.Errorf("%q taken", bad)
		}
	}
}

// Test attestations beside the stores' checks only on a sandbox relay.
func TestCheckAttestation(t *testing.T) {
	for _, c := range []struct {
		stores, test, sandbox, ok bool
	}{
		{false, true, false, true},
		{true, false, false, true},
		{true, false, true, true},
		{true, true, true, true},
		{true, true, false, false},
	} {
		if err := checkAttestation(c.stores, c.test, c.sandbox); (err == nil) != c.ok {
			t.Errorf("stores %v, test %v, sandbox %v: %v", c.stores, c.test, c.sandbox, err)
		}
	}
	// The command itself, before it opens anything.
	err := serveHosted([]string{"--data-dir", t.TempDir(), "--plaintext", "--origin", "ws://127.0.0.1:1", "--test-attestation", "--android-package", "app.example", "--store-sandbox=false"})
	if err == nil || !strings.Contains(err.Error(), "--store-sandbox") {
		t.Errorf("serve-hosted with both and no sandbox: %v", err)
	}
}
