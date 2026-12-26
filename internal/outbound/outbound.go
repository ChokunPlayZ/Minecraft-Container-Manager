// Package outbound provides the HTTP transport for URLs that users can
// influence. It refuses to reach anything but public internet addresses, so
// the panel cannot be used to probe or read from its own network.
package outbound

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"syscall"
	"time"
)

// ErrBlockedAddress is returned for a URL that leads to a non-public address.
// Its text is safe to show to API clients.
var ErrBlockedAddress = errors.New("address not allowed: URL downloads can only reach public internet addresses; upload the file instead")

var (
	cgnat = netip.MustParsePrefix("100.64.0.0/10")
	// IPv6 ranges that carry an IPv4 destination are judged by that destination.
	nat64     = netip.MustParsePrefix("64:ff9b::/96")
	sixToFour = netip.MustParsePrefix("2002::/16")
	reserved  = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),
		netip.MustParsePrefix("255.255.255.255/32"),
		netip.MustParsePrefix("::/96"),          // deprecated IPv4-compatible
		netip.MustParsePrefix("64:ff9b:1::/48"), // local-use NAT64
		netip.MustParsePrefix("fec0::/10"),      // deprecated site-local
	}
)

// public reports whether ip is an ordinary internet unicast address.
func public(ip netip.Addr) bool {
	// Unmap so IPv4-mapped forms are judged as IPv4; drop any zone, which
	// would otherwise stop prefixes from matching.
	ip = ip.Unmap().WithZone("")
	if !ip.IsValid() || ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
		ip.IsMulticast() || ip.IsUnspecified() || cgnat.Contains(ip) {
		return false
	}
	for _, prefix := range reserved {
		if prefix.Contains(ip) {
			return false
		}
	}
	b := ip.As16()
	if nat64.Contains(ip) {
		return public(netip.AddrFrom4([4]byte(b[12:16])))
	}
	if sixToFour.Contains(ip) {
		return public(netip.AddrFrom4([4]byte(b[2:6])))
	}
	return true
}

// control runs after name resolution and immediately before each connection,
// which covers DNS rebinding and every redirect hop.
func control(_, address string, _ syscall.RawConn) error {
	addr, err := netip.ParseAddrPort(address)
	if err != nil || !public(addr.Addr()) {
		return ErrBlockedAddress
	}
	return nil
}

type proxyFunc func(*http.Request) (*url.URL, error)
type lookupFunc func(ctx context.Context, network, host string) ([]netip.Addr, error)

type transport struct {
	proxy           proxyFunc
	lookup          lookupFunc
	direct, proxied *http.Transport
}

func newTransport(proxy proxyFunc, lookup lookupFunc) *transport {
	direct := http.DefaultTransport.(*http.Transport).Clone()
	direct.Proxy = nil
	direct.DialContext = (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second, Control: control}).DialContext
	// The operator's proxy may be on a private address, so connections to it are
	// not guarded. RoundTrip checks the target instead.
	proxied := http.DefaultTransport.(*http.Transport).Clone()
	proxied.Proxy = proxy
	return &transport{proxy: proxy, lookup: lookup, direct: direct, proxied: proxied}
}

// RoundTrip is called once per redirect hop.
func (t *transport) RoundTrip(req *http.Request) (*http.Response, error) {
	proxy, err := t.proxy(req)
	if err == nil && proxy == nil {
		return t.direct.RoundTrip(req)
	}
	if err == nil {
		err = t.checkHost(req.Context(), req.URL.Hostname())
	}
	if err != nil {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, err
	}
	return t.proxied.RoundTrip(req)
}

// checkHost refuses a host the proxy must not be asked to fetch. A name that
// cannot be resolved here is refused too: the proxy might resolve it to an
// internal address. The proxy still does its own lookup, which the panel cannot
// see, so only the proxy can stop a name that resolves differently there.
func (t *transport) checkHost(ctx context.Context, host string) error {
	ips, err := t.lookup(ctx, "ip", host)
	if err != nil {
		return fmt.Errorf("resolve download host: %w", err)
	}
	if len(ips) == 0 {
		return errors.New("resolve download host: no addresses found")
	}
	for _, ip := range ips {
		if !public(ip) {
			return ErrBlockedAddress
		}
	}
	return nil
}

var shared = newTransport(http.ProxyFromEnvironment, net.DefaultResolver.LookupNetIP)

// NewClient returns a client for user-influenced URLs. It honours HTTP_PROXY,
// HTTPS_PROXY and NO_PROXY.
func NewClient(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout, Transport: shared}
}

// Detail drops the request URL from a client error, so that it can be logged
// without recording tokens carried in the URL.
func Detail(err error) error {
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		return urlErr.Err
	}
	return err
}
