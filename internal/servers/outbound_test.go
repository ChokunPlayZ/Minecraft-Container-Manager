package servers

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/mcm-panel/mcm/internal/jars"
	"github.com/mcm-panel/mcm/internal/outbound"
	"github.com/mcm-panel/mcm/internal/proxy"
)

// allowLoopbackDownloads lets a test serve downloads from httptest, which the
// guarded download client refuses.
func allowLoopbackDownloads(s *Store) {
	px := proxy.NewService()
	px.SetClient(&http.Client{})
	s.SetProxy(px)
}

func loopbackServer(t *testing.T) (string, *atomic.Int64) {
	var hits atomic.Int64
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		_, _ = w.Write([]byte("internal secret"))
	}))
	t.Cleanup(ts.Close)
	return ts.URL, &hits
}

func requireBlocked(t *testing.T, err error, hits *atomic.Int64) {
	t.Helper()
	if !errors.Is(err, outbound.ErrBlockedAddress) {
		t.Fatalf("got %v, want a blocked address", err)
	}
	if hits.Load() != 0 {
		t.Fatal("the internal server was contacted")
	}
}

func TestDownloadFromURLBlocksInternalAddresses(t *testing.T) {
	url, hits := loopbackServer(t)
	s, id := newModTestStore(t, "fabric")
	_, err := s.DownloadFromURL(id, url+"/secret", ".", "secret.txt")
	requireBlocked(t, err, hits)
	if _, statErr := os.Stat(filepath.Join(s.dataPath(id), "secret.txt")); !os.IsNotExist(statErr) {
		t.Fatalf("response was saved: %v", statErr)
	}
}

func TestModDownloadBlocksInternalAddresses(t *testing.T) {
	url, hits := loopbackServer(t)
	s, id := newModTestStore(t, "fabric")
	_, err := s.DownloadMod(context.Background(), id, "mod.jar", url+"/mod.jar")
	requireBlocked(t, err, hits)
}

func TestModpackInstallBlocksInternalDownloads(t *testing.T) {
	url, hits := loopbackServer(t)
	s := newTestStore(t, "srv-ssrf", StateStopped)
	s.jars = fixtureJarResolver(t, jars.NewResolver())
	index, err := json.Marshal(modrinthIndex{
		FormatVersion: 1, Game: "minecraft", VersionID: "1", Name: "Probe",
		Dependencies: map[string]string{"minecraft": "1.21.1", "fabric-loader": "0.16.5"},
		Files:        []modrinthIndexFile{{Path: "config/probe.txt", Downloads: []string{url + "/probe"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(createTestZip(t, map[string]string{"modrinth.index.json": string(index)}))
	if err != nil {
		t.Fatal(err)
	}
	pack := filepath.Join(t.TempDir(), "pack.mrpack")
	if err := os.WriteFile(pack, data, 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = s.InstallModpack(context.Background(), "srv-ssrf", pack, InstallModpackOpts{Source: "upload"})
	requireBlocked(t, err, hits)
}
