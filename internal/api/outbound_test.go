package api

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mcm-panel/mcm/internal/proxy"
)

type failingTransport struct{}

func (failingTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, errors.New("dial tcp 10.1.2.3:22: connect: connection refused")
}

func inspectURL(s *Server, url string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/api/modpack/inspect", strings.NewReader(`{"url":"`+url+`"}`))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	s.handleInspectModpack(w, r)
	return w
}

func TestInspectModpackBlocksInternalAddresses(t *testing.T) {
	hit := false
	ts := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hit = true }))
	defer ts.Close()

	w := inspectURL(&Server{}, ts.URL)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "blocked_address") || hit {
		t.Fatalf("status=%d hit=%v body=%s", w.Code, hit, w.Body)
	}
}

func TestInspectModpackHidesTransportErrors(t *testing.T) {
	px := proxy.NewService()
	px.SetClient(&http.Client{Transport: failingTransport{}})

	w := inspectURL(&Server{proxy: px}, "http://example.test/pack.mrpack")
	if w.Code != http.StatusBadGateway || strings.Contains(w.Body.String(), "10.1.2.3") || strings.Contains(w.Body.String(), "refused") {
		t.Fatalf("status=%d body=%s", w.Code, w.Body)
	}
}
