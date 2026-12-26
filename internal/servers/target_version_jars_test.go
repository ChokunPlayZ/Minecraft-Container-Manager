package servers

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/mcm-panel/mcm/internal/proxy"
)

func TestGetModAvailableJarsForTargetVersion(t *testing.T) {
	st, serverID := newModTestStore(t, "fabric")
	ctx := context.Background()
	dir := filepath.Join(st.dataPath(serverID), "mods")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "example.jar"), []byte("jar"), 0o644); err != nil {
		t.Fatal(err)
	}
	writeModMeta(dir, "example.jar", ModDownloadMeta{ProjectID: "example", ProjectSlug: "example", Provider: "modrinth"})

	var requested string
	px := proxy.NewService()
	px.SetClient(&http.Client{Transport: roundTripFunc(func(r *http.Request) *http.Response {
		if r.Method == http.MethodGet {
			requested = r.URL.Query().Get("game_versions")
		}
		return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: io.NopCloser(bytes.NewReader([]byte("[]")))}
	})})
	st.SetProxy(px)

	// The second and third calls would be served from the first one's cache
	// entry if versions were not part of the cache key.
	for _, tc := range []struct{ target, want string }{
		{"", `["1.21.4"]`},
		{" 1.20.1 ", `["1.20.1"]`},
	} {
		requested = ""
		if _, err := st.GetModAvailableJars(ctx, serverID, "example", tc.target); err != nil {
			t.Fatalf("target %q: %v", tc.target, err)
		}
		if requested != tc.want {
			t.Errorf("target %q requested game_versions %q, want %q", tc.target, requested, tc.want)
		}
	}
}
