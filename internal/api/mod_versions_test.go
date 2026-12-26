package api

import (
	"archive/zip"
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mcm-panel/mcm/internal/proxy"
	"github.com/mcm-panel/mcm/internal/servers"
)

func TestModVersionsUsesTargetVersionQuery(t *testing.T) {
	_, _, store, handler, token := newDNSTestServer(t)
	var jar bytes.Buffer
	archive := zip.NewWriter(&jar)
	entry, err := archive.Create("plugin.yml")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := entry.Write([]byte("name: Example\nversion: 1.0\nmain: example.Main\n")); err != nil {
		t.Fatal(err)
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	mod, err := store.UploadMod(context.Background(), "srv-demo", "example.jar", &jar,
		servers.ModDownloadMeta{ProjectID: "example", ProjectSlug: "example", Provider: "modrinth"})
	if err != nil {
		t.Fatalf("upload mod: %v", err)
	}
	transport := &fakeAPITransport{}
	// Answer the installed-hash lookup and the version listing.
	for range 4 {
		transport.responses = append(transport.responses, &http.Response{
			StatusCode: http.StatusOK, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("[]")),
		})
	}
	px := proxy.NewService()
	px.SetClient(&http.Client{Transport: transport})
	store.SetProxy(px)

	req := httptest.NewRequest(http.MethodGet, "/api/servers/srv-demo/mods/"+mod.Name+"/versions?target_version=1.20.1", nil)
	addAuthAndCSRF(t, req, token)
	res := httptest.NewRecorder()
	handler.ServeHTTP(res, req)
	if res.Code != http.StatusOK {
		t.Fatalf("status %d: %s", res.Code, res.Body)
	}
	for _, upstream := range transport.requests {
		if upstream.URL.Query().Get("game_versions") == `["1.20.1"]` {
			return
		}
	}
	t.Fatal("no catalog request used the target version")
}
