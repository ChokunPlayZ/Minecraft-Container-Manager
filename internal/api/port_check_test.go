package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/mcm-panel/mcm/internal/auth"
	"github.com/mcm-panel/mcm/internal/db"
	"github.com/mcm-panel/mcm/internal/jars"
	"github.com/mcm-panel/mcm/internal/servers"
)

// newSeededAPI returns an API with one stopped, unprovisioned Paper server on
// port 25570 and a function issuing authenticated GETs.
func newSeededAPI(t *testing.T) (func(context.Context, string) *httptest.ResponseRecorder, string) {
	t.Helper()
	dir := t.TempDir()
	store, err := db.Open(filepath.Join(dir, "mcm.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { store.Close() })
	users := auth.NewUsers(store.DB)
	user, err := users.Create(context.Background(), "admin@example.com", "password123")
	if err != nil {
		t.Fatal(err)
	}
	sessions := auth.NewManager(store.DB)
	token, err := sessions.Create(context.Background(), user.ID)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Format(time.RFC3339)
	const id = "seeded-server"
	if _, err := store.DB.Exec(
		`INSERT INTO servers (id, name, server_type, version, build, ram_mb, cpu_limit, memory_limit_mb, host_port, extra_ports, container_id, state, created_at, updated_at)
		 VALUES (?, 'seeded', 'paper', '1.21.1', '', 1024, 0, 0, 25570, '[]', '', 'stopped', ?, ?)`, id, now, now); err != nil {
		t.Fatal(err)
	}
	handler := New(Options{
		DB: store, Users: users, Sessions: sessions,
		Servers: servers.NewStore(store, nil, jars.NewResolver(), 25565, 25575, dir, ""),
	})
	return func(ctx context.Context, url string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, url, nil).WithContext(ctx)
		req.AddCookie(&http.Cookie{Name: auth.CookieName, Value: token})
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}, id
}

func TestHandleCheckPortHonorsProtocol(t *testing.T) {
	get, _ := newSeededAPI(t)
	for query, inUse := range map[string]bool{"": true, "&protocol=tcp": true, "&protocol=udp": false} {
		w := get(context.Background(), "/api/ports/check?port=25570"+query)
		var body struct {
			InUse bool `json:"in_use"`
		}
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &body) != nil || body.InUse != inUse {
			t.Errorf("query %q: status %d body %s, want in_use=%v", query, w.Code, w.Body, inUse)
		}
	}
	if w := get(context.Background(), "/api/ports/check?port=25570&protocol=sctp"); w.Code != http.StatusBadRequest {
		t.Errorf("unknown protocol status = %d, want 400", w.Code)
	}
}
