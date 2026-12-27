package api

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"testing"

	"github.com/mcm-panel/mcm/internal/auth"
	"github.com/mcm-panel/mcm/internal/backups"
	"github.com/mcm-panel/mcm/internal/servers"
	"github.com/mcm-panel/mcm/internal/storage"
)

func TestBackupDestinationAPI(t *testing.T) {
	store, _ := newUsersTestServer(t)
	users := auth.NewUsers(store.DB)
	admin, err := users.Create(context.Background(), "admin@example.test", "hash")
	if err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	handler := New(Options{
		DB: store, Users: users, Sessions: auth.NewManager(store.DB),
		Servers: servers.NewStore(store, nil, nil, 25565, 25575, dataDir, ""),
		Backups: backups.New(store.DB, backups.S3Config{}, dataDir),
	})
	token := mustSession(t, store, admin.ID)
	const route = "/api/settings/backup-destination"
	type response struct {
		Path   string          `json:"path"`
		Custom bool            `json:"custom"`
		Drives []storage.Drive `json:"drives"`
	}
	rr := permissionRequest(t, handler, token, "GET", route, "")
	var got response
	if err := json.Unmarshal(rr.Body.Bytes(), &got); rr.Code != http.StatusOK || err != nil {
		t.Fatalf("read = %d %s", rr.Code, rr.Body)
	}
	if got.Custom || got.Path != filepath.Join(storage.ResolvePath(dataDir), "backups") || got.Drives == nil {
		t.Fatalf("default destination = %+v", got)
	}
	for _, body := range []string{`{}`, `{"path":null}`, `{"path":5}`, `{"path":"relative"}`, `{"path":"/missing-drive/folder/mcm"}`} {
		if rr := permissionRequest(t, handler, token, "PUT", route, body); rr.Code != http.StatusBadRequest {
			t.Fatalf("accepted %s: %d %s", body, rr.Code, rr.Body)
		}
	}
	if rr := permissionRequest(t, handler, token, "PUT", route, `{"path":""}`); rr.Code != http.StatusOK {
		t.Fatalf("reset = %d %s", rr.Code, rr.Body)
	}
	// The generic endpoint would skip the drive checks.
	if rr := permissionRequest(t, handler, token, "PUT", "/api/settings", `{"settings":{"backup_destination":"/tmp"}}`); rr.Code != http.StatusBadRequest {
		t.Fatalf("generic settings bypassed validation: %d %s", rr.Code, rr.Body)
	}
	rr = permissionRequest(t, handler, token, "GET", "/api/system/capacity", "")
	var capacity struct {
		Disk   *storage.DiskUsage `json:"disk"`
		Drives []storage.Drive    `json:"drives"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &capacity); rr.Code != http.StatusOK || err != nil || capacity.Disk == nil || capacity.Drives == nil {
		t.Fatalf("capacity = %d %s", rr.Code, rr.Body)
	}
}
