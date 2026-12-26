package api

import (
	"context"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/mcm-panel/mcm/internal/backups"
	"github.com/mcm-panel/mcm/internal/db"
	"github.com/mcm-panel/mcm/internal/servers"
)

func requireAttachment(t *testing.T, w *httptest.ResponseRecorder, want string) {
	t.Helper()
	header := w.Header().Get("Content-Disposition")
	kind, params, err := mime.ParseMediaType(header)
	if w.Code != http.StatusOK || err != nil || kind != "attachment" || len(params) != 1 || params["filename"] != want {
		t.Errorf("status=%d header=%q parsed=%v err=%v, want filename %q", w.Code, header, params, err, want)
	}
}

func TestDownloadsEscapeFilenames(t *testing.T) {
	dir := t.TempDir()
	database, err := db.Open(filepath.Join(dir, "mcm.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	seedPermissionServer(t, database, "one", 25565)
	store := backups.New(database.DB, backups.S3Config{}, dir)
	s := &Server{servers: servers.NewStore(database, nil, nil, 25565, 25575, dir, ""), backups: store}
	files := filepath.Join(dir, "servers", "one")
	archives := filepath.Join(dir, "backups", "one")
	for _, path := range []string{files, archives} {
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	names := []string{"server.properties", "my world.zip", "zoë.txt"}
	if runtime.GOOS != "windows" {
		names = append(names, `a"; filename="evil.sh`, "line\r\nbreak.txt")
	}
	for _, name := range names {
		if err := os.WriteFile(filepath.Join(files, name), []byte("data"), 0o644); err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		q := r.URL.Query()
		q.Set("path", name)
		r.URL.RawQuery = q.Encode()
		r.SetPathValue("id", "one")
		w := httptest.NewRecorder()
		s.handleDownloadFile(w, r)
		requireAttachment(t, w, name)
	}

	for i, name := range []string{"nightly", "before update", `a"; filename="evil.sh`} {
		id := string(rune('a' + i))
		if _, err := database.DB.ExecContext(context.Background(),
			`INSERT INTO backups(id,server_id,name,status,location,created_at) VALUES(?,'one',?,'completed','local:test','2026-10-30T00:00:00Z')`, id, name); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(archives, id+".tar.gz"), []byte("archive"), 0o600); err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.SetPathValue("backupId", id)
		w := httptest.NewRecorder()
		s.handleDownloadBackup(w, r)
		requireAttachment(t, w, name+".tar.gz")
	}
}
