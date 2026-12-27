package backups

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mcm-panel/mcm/internal/db"
)

func openTestStore(t *testing.T) (*Store, *db.Store) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "test.db")
	handle, err := db.Open(path)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { handle.Close() })
	s := New(handle.DB, S3Config{}, t.TempDir())
	for _, id := range []string{"srv-local-test", "srv-prog-test", "server"} {
		seedBackupServer(t, s, id)
	}
	return s, handle
}

func TestListAndFeedbackLifecycle(t *testing.T) {
	s, _ := openTestStore(t)
	ctx := context.Background()

	// Insert two records directly and verify List order (newest first).
	records := []struct {
		id, server, name, loc, status, ts string
		size                              int64
	}{
		{"b1", "srv1", "one", "backups/srv1/b1.tar.gz", StatusCompleted, "2026-01-01T00:00:00Z", 100},
		{"b2", "srv1", "two", "backups/srv1/b2.tar.gz", StatusPending, "2026-01-02T00:00:00Z", 200},
	}
	for _, r := range records {
		if _, err := s.db.ExecContext(ctx,
			`INSERT INTO backups (id, server_id, name, size_bytes, location, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			r.id, r.server, r.name, r.size, r.loc, r.status, r.ts); err != nil {
			t.Fatalf("insert %s: %v", r.id, err)
		}
	}

	list, err := s.List(ctx, "srv1")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(list) != 2 {
		t.Fatalf("want 2 backups, got %d", len(list))
	}
	if list[0].ID != "b2" || list[1].ID != "b1" {
		t.Fatalf("unexpected order: got %#v", []string{list[0].ID, list[1].ID})
	}

	b, err := s.Get(ctx, "b1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if b.SizeBytes != 100 || b.Status != StatusCompleted {
		t.Fatalf("unexpected backup: %#v", b)
	}

	if err := s.SetStatus(ctx, "b1", StatusFailed); err != nil {
		t.Fatalf("set status: %v", err)
	}
	b, err = s.Get(ctx, "b1")
	if err != nil {
		t.Fatalf("reget: %v", err)
	}
	if b.Status != StatusFailed {
		t.Fatalf("status not updated: %#v", b)
	}
}

func TestDeletePreservesRecordWithoutS3(t *testing.T) {
	s, _ := openTestStore(t)
	ctx := context.Background()
	if _, err := s.db.ExecContext(ctx,
		`INSERT INTO backups (id, server_id, name, size_bytes, location, status, created_at) VALUES (?, ?, ?, 0, ?, ?, ?)`,
		"b1", "srv1", "n", "loc", StatusCompleted, "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert: %v", err)
	}
	if err := s.Delete(ctx, "b1"); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("expected unavailable S3 storage, got: %v", err)
	}
	if _, err := s.Get(ctx, "b1"); err != nil {
		t.Fatalf("archive record lost without deleting S3 object: %v", err)
	}
}

func TestRetentionKeepsConfiguredCount(t *testing.T) {
	s, handle := openTestStore(t)
	ctx := context.Background()

	// Configure retention of 2 backups per server.
	if _, err := handle.DB.ExecContext(ctx,
		`INSERT INTO settings (key, value) VALUES ('backup_retention', '2') ON CONFLICT(key) DO UPDATE SET value = excluded.value`); err != nil {
		t.Fatalf("set retention: %v", err)
	}

	// Insert five records for srv2.
	for i := 0; i < 5; i++ {
		id := string(rune('a' + i))
		if _, err := s.db.ExecContext(ctx,
			`INSERT INTO backups (id, server_id, name, size_bytes, location, status, created_at) VALUES (?, ?, ?, 0, ?, ?, ?)`,
			"b"+id, "srv2", "n", "loc-"+id, StatusCompleted, "2026-01-00T00:00:00Z"); err != nil {
			t.Fatalf("insert %s: %v", id, err)
		}
	}

	if err := s.enforceRetention(ctx, "srv2"); err != nil {
		t.Fatalf("enforce retention: %v", err)
	}

	list, err := s.List(ctx, "srv2")
	if err != nil {
		t.Fatalf("list after retention: %v", err)
	}
	if len(list) != 2 {
		t.Fatalf("want 2 backups after retention, got %d", len(list))
	}
}

func TestArchiveAndExtractRoundTrip(t *testing.T) {
	s, _ := openTestStore(t)
	ctx := context.Background()

	serverID := "srv-rtt"
	srcDir := s.serverDataDir(serverID)
	if err := os.MkdirAll(filepath.Join(srcDir, "world"), 0o755); err != nil {
		t.Fatalf("mkdir world: %v", err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "world", "level.dat"), []byte("minecraft-data"), 0o644); err != nil {
		t.Fatalf("write level.dat: %v", err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "server.properties"), []byte("online-mode=true\n"), 0o644); err != nil {
		t.Fatalf("write server.properties: %v", err)
	}

	archivePath, err := s.archiveWorld(ctx, serverID, s.backupDir, false)
	if err != nil {
		t.Fatalf("archive: %v", err)
	}
	defer os.Remove(archivePath)

	// Extract into a fresh server id and verify content round-trips.
	newID := "srv-restored"
	if err := s.extractWorld(ctx, newID, archivePath); err != nil {
		t.Fatalf("extract: %v", err)
	}
	restoredData, err := os.ReadFile(filepath.Join(s.serverDataDir(newID), "world", "level.dat"))
	if err != nil {
		t.Fatalf("read restored level.dat: %v", err)
	}
	if string(restoredData) != "minecraft-data" {
		t.Fatalf("restored data mismatch: %q", string(restoredData))
	}
	props, err := os.ReadFile(filepath.Join(s.serverDataDir(newID), "server.properties"))
	if err != nil {
		t.Fatalf("read restored server.properties: %v", err)
	}
	if string(props) != "online-mode=true\n" {
		t.Fatalf("restored props mismatch: %q", string(props))
	}
}

func TestLocalBackupLifecycle(t *testing.T) {
	s, _ := openTestStore(t)
	ctx := context.Background()
	serverID := "srv-local-test"

	// Create dummy server world data
	srcDir := s.serverDataDir(serverID)
	if err := os.MkdirAll(filepath.Join(srcDir, "world"), 0o755); err != nil {
		t.Fatalf("mkdir world: %v", err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "world", "level.dat"), []byte("my-world-data"), 0o644); err != nil {
		t.Fatalf("write level.dat: %v", err)
	}

	// Create local backup without S3 configured
	b, err := s.Backup(ctx, serverID, "local-snap", "local")
	if err != nil {
		t.Fatalf("Backup local: %v", err)
	}
	if b.Status != StatusCompleted {
		t.Errorf("expected status completed, got %s", b.Status)
	}
	localPath := s.localBackupPath(serverID, b.ID)
	if fi, err := os.Stat(localPath); err != nil || fi.Size() == 0 {
		t.Fatalf("local backup file %s not found or empty: %v", localPath, err)
	}

	// Test OpenBackup
	rc, size, name, err := s.OpenBackup(ctx, b.ID)
	if err != nil {
		t.Fatalf("OpenBackup: %v", err)
	}
	if size == 0 || name != "local-snap.tar.gz" {
		t.Errorf("unexpected size=%d name=%s", size, name)
	}
	rc.Close()

	// Modify world, then restore
	if err := os.WriteFile(filepath.Join(srcDir, "world", "level.dat"), []byte("corrupted"), 0o644); err != nil {
		t.Fatalf("corrupt world: %v", err)
	}
	if err := s.Restore(ctx, b.ID); err != nil {
		t.Fatalf("Restore: %v", err)
	}
	restored, err := os.ReadFile(filepath.Join(srcDir, "world", "level.dat"))
	if err != nil {
		t.Fatalf("read restored world: %v", err)
	}
	if string(restored) != "my-world-data" {
		t.Errorf("expected 'my-world-data', got %q", string(restored))
	}

	// Test Delete removes local file and db record
	if err := s.Delete(ctx, b.ID); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := os.Stat(localPath); !os.IsNotExist(err) {
		t.Errorf("expected local file to be removed, got err: %v", err)
	}
	if _, err := s.Get(ctx, b.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("expected ErrNotFound from Get, got: %v", err)
	}
}

func TestBackupProgressAndUpload(t *testing.T) {
	s, _ := openTestStore(t)
	ctx := context.Background()
	serverID := "srv-prog-test"

	srcDir := s.serverDataDir(serverID)
	if err := os.MkdirAll(filepath.Join(srcDir, "world"), 0o755); err != nil {
		t.Fatalf("mkdir world: %v", err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "world", "level.dat"), []byte("test-progress-world"), 0o644); err != nil {
		t.Fatalf("write level.dat: %v", err)
	}

	// Subscribe to progress
	ch, cancel := s.SubscribeProgress(serverID)
	defer cancel()

	b, err := s.Backup(ctx, serverID, "prog-backup", "local")
	if err != nil {
		t.Fatalf("Backup: %v", err)
	}
	if b == nil || b.ID == "" {
		t.Fatalf("expected valid backup, got: %#v", b)
	}

	// Check that we received progress
	select {
	case p := <-ch:
		if p.ServerID != serverID {
			t.Errorf("unexpected server ID in progress: %s", p.ServerID)
		}
	default:
	}

	p := s.GetProgress(serverID)
	if p == nil || p.Stage != "completed" || p.Percent != 100 {
		t.Fatalf("expected completed progress, got: %#v", p)
	}

	// Test UploadBackup
	uploadContent := string(validBackupBytes(t, s, serverID))
	upBackup, err := s.UploadBackup(ctx, serverID, "manual-upload", strings.NewReader(uploadContent), int64(len(uploadContent)), "local")
	if err != nil {
		t.Fatalf("UploadBackup: %v", err)
	}
	if upBackup.SizeBytes != int64(len(uploadContent)) {
		t.Errorf("expected size %d, got %d", len(uploadContent), upBackup.SizeBytes)
	}

	upProg := s.GetProgress(serverID)
	if upProg == nil || upProg.Operation != "upload" || upProg.Stage != "completed" {
		t.Fatalf("expected completed upload progress, got: %#v", upProg)
	}
}

func seedBackupServer(t *testing.T, s *Store, id string) {
	t.Helper()
	_, err := s.db.Exec(`INSERT OR IGNORE INTO servers(id,name,server_type,version,ram_mb,host_port,state,created_at,updated_at) VALUES(?,?,'custom','custom',1024,0,'stopped','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`, id, id)
	if err != nil {
		t.Fatal(err)
	}
}
func validBackupBytes(t *testing.T, s *Store, id string) []byte {
	t.Helper()
	seedBackupServer(t, s, id)
	file, err := s.archiveWorld(context.Background(), id, s.backupDir, false)
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(file)
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	return data
}
