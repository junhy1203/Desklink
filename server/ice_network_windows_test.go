package main

import (
	"net/netip"
	"strings"
	"testing"

	"github.com/pion/ice/v4"
)

func TestICEPrefersWiredOnTheSameLAN(t *testing.T) {
	networks := newICEHostNetworks(
		[]netip.Prefix{netip.MustParsePrefix("192.168.0.10/24"), netip.MustParsePrefix("fd00:1::a/64")},
		[]netip.Prefix{netip.MustParsePrefix("192.168.0.8/24"), netip.MustParsePrefix("fd00:1::8/64"), netip.MustParsePrefix("10.10.0.8/24")},
	)
	const wired = "candidate:1 1 udp 2130706431 192.168.0.10 50000 typ host"
	const wifi = "candidate:2 1 udp 2130706431 192.168.0.8 50001 typ host generation 0"
	const wifi6 = "candidate:3 1 udp 2130706431 fd00:1::8 50002 typ host"
	const reflexive = "candidate:4 1 udp 1694498815 203.0.113.7 50003 typ srflx raddr 192.168.0.8 rport 50001"
	const relay = "candidate:5 1 udp 16777215 203.0.113.8 50004 typ relay raddr 192.168.0.8 rport 50001"
	const otherLAN = "candidate:6 1 udp 2130706431 10.10.0.8 50001 typ host"
	const tcp = "candidate:7 1 tcp 16777215 192.168.0.8 50004 typ host tcptype passive"
	for _, original := range []string{wired, wifi, wifi6, reflexive, relay, otherLAN, tcp} {
		changed := networks.preferWired(original)
		if want := original == wifi || original == wifi6 || original == reflexive; (original != changed) != want {
			t.Fatalf("unexpected change to candidate: %q -> %q", original, changed)
		}
		before, err := ice.UnmarshalCandidate(original)
		if err != nil {
			t.Fatal(err)
		}
		after, err := ice.UnmarshalCandidate(changed)
		if err != nil {
			t.Fatal(err)
		}
		const keepTypeAndComponent = 0xff0000ff
		if before.Priority()&keepTypeAndComponent != after.Priority()&keepTypeAndComponent ||
			(changed != original && before.Priority() <= after.Priority()) {
			t.Fatalf("unexpected candidate priority: %d -> %d", before.Priority(), after.Priority())
		}
		oldFields, newFields := strings.Fields(original), strings.Fields(changed)
		newFields[3] = oldFields[3]
		if strings.Join(newFields, " ") != original {
			t.Fatalf("candidate fields changed outside priority: %q", changed)
		}
	}
	answer := "v=0\r\na=" + wifi + "\r\na=" + wired + "\r\na=end-of-candidates\r\n"
	want := strings.Replace(answer, wifi, networks.preferWired(wifi), 1)
	if got := networks.preferWiredSDP(answer); got != want {
		t.Fatalf("candidate priorities differ between answer and trickle: %q", got)
	}
	wifiOnly := newICEHostNetworks(nil, []netip.Prefix{netip.MustParsePrefix("192.168.0.8/24")})
	if wifiOnly.preferWired(wifi) != wifi || wifiOnly.preferWiredSDP(answer) != answer {
		t.Fatal("changed Wi-Fi candidate without a wired alternative")
	}
}
