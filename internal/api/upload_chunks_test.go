package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mcm-panel/mcm/internal/auth"
	"github.com/mcm-panel/mcm/internal/config"
	"github.com/mcm-panel/mcm/internal/db"
	"github.com/mcm-panel/mcm/internal/servers"
)

func TestUploadChunkAssemblesFile(t *testing.T) {
	dir := t.TempDir()
	database, err := db.Open(filepath.Join(dir, "mcm.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	ctx := context.Background()
	users := auth.NewUsers(database.DB)
	user, err := users.Create(ctx, "admin@example.test", "hash")
	if err != nil {
		t.Fatal(err)
	}
	sessions := auth.NewManager(database.DB)
	token, err := sessions.Create(ctx, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = database.DB.Exec(`INSERT INTO servers(id,name,server_type,version,ram_mb,host_port,state,created_at,updated_at) VALUES('s','Test','custom','custom',1024,0,'stopped','now','now')`); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "servers/s/mods"), 0o755); err != nil {
		t.Fatal(err)
	}
	store := servers.NewStore(database, nil, nil, 25565, 25575, dir, "")
	handler := New(Options{DB: database, Servers: store, Users: users, Sessions: sessions, Cfg: &config.Config{DataDir: dir}})
	call := func(query, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/servers/s/files/upload-chunk?"+query, strings.NewReader(body))
		req.AddCookie(&http.Cookie{Name: auth.CookieName, Value: token})
		req.AddCookie(&http.Cookie{Name: CSRFCookieName, Value: "csrf-token"})
		req.Header.Set(csrfHeaderName, "csrf-token")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}
	id := strings.Repeat("ab", 16)
	base := "upload_id=" + id + "&dir=mods&name=big.jar&total=11"

	if rec := call(base+"&offset=0", "hello "); rec.Code != http.StatusAccepted {
		t.Fatalf("first chunk: %d %s", rec.Code, rec.Body)
	}
	if rec := call(base+"&offset=3", "xx"); rec.Code != http.StatusConflict {
		t.Fatalf("wrong offset: want 409, got %d", rec.Code)
	}
	if rec := call(base+"&offset=6", "world"); rec.Code != http.StatusCreated {
		t.Fatalf("last chunk: %d %s", rec.Code, rec.Body)
	}
	got, err := os.ReadFile(filepath.Join(dir, "servers/s/mods/big.jar"))
	if err != nil || string(got) != "hello world" {
		t.Fatalf("assembled file = %q, %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "upload-staging", id)); !os.IsNotExist(err) {
		t.Fatalf("staging file not removed: %v", err)
	}
	if rec := call("upload_id="+id+"&dir=mods&name=../x&total=1&offset=0", "x"); rec.Code != http.StatusBadRequest {
		t.Fatalf("bad name: want 400, got %d", rec.Code)
	}
}
