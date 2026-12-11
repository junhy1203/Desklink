package main

import (
	"net/netip"
	"strconv"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

type iceHostNetworks struct {
	adapters     map[netip.Addr]string
	wifiFallback map[netip.Addr]bool
}

func hostICENetworks() iceHostNetworks {
	size := uint32(15000) // Windows' recommended initial buffer for adapters.
	for {
		buf := make([]byte, size)
		first := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buf[0]))
		flags := uint32(windows.GAA_FLAG_SKIP_ANYCAST | windows.GAA_FLAG_SKIP_MULTICAST | windows.GAA_FLAG_SKIP_DNS_SERVER)
		err := windows.GetAdaptersAddresses(windows.AF_UNSPEC, flags, 0, first, &size)
		if err == windows.ERROR_BUFFER_OVERFLOW && size > uint32(len(buf)) {
			continue
		}
		if err != nil || size == 0 {
			return iceHostNetworks{}
		}
		var wired, wifi []netip.Prefix
		for adapter := first; adapter != nil; adapter = adapter.Next {
			if adapter.OperStatus != windows.IfOperStatusUp {
				continue
			}
			var prefixes *[]netip.Prefix
			switch adapter.IfType {
			case windows.IF_TYPE_ETHERNET_CSMACD:
				prefixes = &wired
			case windows.IF_TYPE_IEEE80211:
				prefixes = &wifi
			default:
				continue
			}
			for address := adapter.FirstUnicastAddress; address != nil; address = address.Next {
				ip, ok := netip.AddrFromSlice(address.Address.IP())
				if !ok || !ip.IsGlobalUnicast() || address.DadState != windows.IpDadStatePreferred {
					continue
				}
				prefix := netip.PrefixFrom(ip.Unmap(), int(address.OnLinkPrefixLength))
				if prefix.IsValid() && prefix.Bits() > 0 {
					*prefixes = append(*prefixes, prefix)
				}
			}
		}
		return newICEHostNetworks(wired, wifi)
	}
}

func newICEHostNetworks(wired, wifi []netip.Prefix) iceHostNetworks {
	networks := iceHostNetworks{adapters: make(map[netip.Addr]string), wifiFallback: make(map[netip.Addr]bool)}
	for _, lan := range wired {
		networks.adapters[lan.Addr()] = "ethernet"
	}
	for _, wireless := range wifi {
		ip := wireless.Addr()
		networks.adapters[ip] = "wifi"
		for _, lan := range wired {
			if lan.Contains(ip) && wireless.Contains(lan.Addr()) {
				networks.wifiFallback[ip] = true
				break
			}
		}
	}
	return networks
}

func (n iceHostNetworks) adapter(address string) string {
	ip, _ := netip.ParseAddr(address)
	return n.adapters[ip.Unmap().WithZone("")]
}

func (n iceHostNetworks) preferWired(candidate string) string {
	if len(n.wifiFallback) == 0 {
		return candidate
	}
	fields := strings.Fields(candidate)
	if len(fields) < 8 || !strings.HasPrefix(fields[0], "candidate:") || !strings.EqualFold(fields[2], "udp") || fields[6] != "typ" {
		return candidate
	}
	address := fields[4]
	switch fields[7] {
	case "host":
	case "srflx", "prflx":
		address = ""
		for i := 8; i+1 < len(fields); i += 2 {
			if fields[i] == "raddr" {
				address = fields[i+1]
				break
			}
		}
	default:
		return candidate
	}
	ip, err := netip.ParseAddr(address)
	if err != nil || !n.wifiFallback[ip.Unmap().WithZone("")] {
		return candidate
	}
	priority, err := strconv.ParseUint(fields[3], 10, 32)
	if err != nil {
		return candidate
	}
	// Change only ICE's local preference. Keep the Wi-Fi candidate available
	// when the viewer's connectivity checks cannot reach the wired candidate.
	const localPreferenceMask = 0xffff << 8
	localPreference := (priority & localPreferenceMask) >> 8
	priority = priority&^localPreferenceMask | (localPreference/2)<<8
	fields[3] = strconv.FormatUint(priority, 10)
	return strings.Join(fields, " ")
}

func (n iceHostNetworks) preferWiredSDP(sdp string) string {
	if len(n.wifiFallback) == 0 {
		return sdp
	}
	lines := strings.Split(sdp, "\r\n")
	for i, line := range lines {
		if strings.HasPrefix(line, "a=candidate:") {
			lines[i] = "a=" + n.preferWired(line[2:])
		}
	}
	return strings.Join(lines, "\r\n")
}
