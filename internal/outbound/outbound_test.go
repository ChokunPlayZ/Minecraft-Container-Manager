package outbound

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestPublicAddresses(t *testing.T) {
	for _, ip := range []string{
		"127.0.0.1", "127.8.8.8", "::1", "10.0.0.1", "172.16.4.4", "192.168.1.1",
		"169.254.169.254", "fe80::1", "fe80::1%en0", "fc00::1", "fd00:ec2::254", "fec0::1",
		"0.0.0.0", "0.1.2.3", "::", "224.0.0.1", "239.255.255.250", "ff02::1", "255.255.255.255",
		"100.64.0.1", "100.100.100.200", "100.127.255.255",
		"::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:100.64.0.1", "::127.0.0.1",
		"64:ff9b::a00:1", "64:ff9b:1::1", "2002:7f00:1::",
	} {
		if public(netip.MustParseAddr(ip)) {
			t.Errorf("%s must be blocked", ip)
		}
	}
	for _, ip := range []string{
		"1.1.1.1", "93.184.216.34", "100.63.255.255", "100.128.0.0", "172.32.0.1",
		"::ffff:1.1.1.1", "2606:4700:4700::1111", "64:ff9b::101:101",
	} {
		if !public(netip.MustParseAddr(ip)) {
			t.Errorf("%s must be allowed", ip)
		}
	}
}

func TestDirectConnectionsCheckTheResolvedAddress(t *testing.T) {
	hit := false
	ts := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hit = true }))
	defer ts.Close()
	_, port, _ := net.SplitHostPort(ts.Listener.Addr().String())

	// ProxyFromEnvironment never proxies these, whatever the environment says.
	for _, target := range []string{ts.URL, "http://localhost:" + port} {
		_, err := NewClient(5 * time.Second).Get(target)
		if !errors.Is(err, ErrBlockedAddress) {
			t.Errorf("GET %s: got %v", target, err)
		}
	}
	if hit {
		t.Fatal("a blocked request reached the server")
	}
}

// fakeProxy is an operator proxy on a private address. It redirects
// /redirect?to=URL and answers everything else.
func fakeProxy(t *testing.T) (*url.URL, *[]string) {
	var seen []string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.URL.Host)
		if to := r.URL.Query().Get("to"); to != "" {
			http.Redirect(w, r, to, http.StatusFound)
		}
	}))
	t.Cleanup(ts.Close)
	u, err := url.Parse(ts.URL)
	if err != nil {
		t.Fatal(err)
	}
	return u, &seen
}

func fakeLookup(_ context.Context, _, host string) ([]netip.Addr, error) {
	switch host {
	case "public.test", "cdn.test":
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	case "private.test":
		return []netip.Addr{netip.MustParseAddr("93.184.216.34"), netip.MustParseAddr("10.0.0.5")}, nil
	case "empty.test":
		return nil, nil
	}
	return nil, &net.DNSError{Err: "no such host", Name: host}
}

func TestProxiedRequestsCheckEveryTarget(t *testing.T) {
	proxyURL, seen := fakeProxy(t)
	client := &http.Client{Transport: newTransport(func(*http.Request) (*url.URL, error) { return proxyURL, nil }, fakeLookup)}

	res, err := client.Get("http://public.test/redirect?to=http://cdn.test/file")
	if err != nil {
		t.Fatalf("public redirect through a private proxy: %v", err)
	}
	res.Body.Close()
	if strings.Join(*seen, ",") != "public.test,cdn.test" {
		t.Fatalf("proxy saw %v", *seen)
	}

	for _, target := range []string{"http://private.test/", "http://public.test/redirect?to=http://private.test/"} {
		if _, err := client.Get(target); !errors.Is(err, ErrBlockedAddress) {
			t.Errorf("GET %s: got %v", target, err)
		}
	}
	for _, host := range []string{"unknown.test", "empty.test"} {
		if _, err := client.Get("http://" + host + "/"); err == nil {
			t.Errorf("%s has no address but was handed to the proxy", host)
		}
	}
	for _, host := range *seen {
		if host == "private.test" || host == "unknown.test" || host == "empty.test" {
			t.Errorf("proxy was asked for %s", host)
		}
	}
}

func TestRedirectFromAllowedHostToDirectPrivateAddressIsBlocked(t *testing.T) {
	proxyURL, _ := fakeProxy(t)
	client := &http.Client{Transport: newTransport(func(r *http.Request) (*url.URL, error) {
		if r.URL.Hostname() == "public.test" {
			return proxyURL, nil
		}
		return nil, nil
	}, fakeLookup)}
	_, err := client.Get("http://public.test/redirect?to=" + url.QueryEscape(proxyURL.String()+"/secret"))
	if !errors.Is(err, ErrBlockedAddress) {
		t.Fatalf("got %v", err)
	}
}
