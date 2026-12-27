package backups

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Restores are bounded by free disk space rather than a fixed archive size.
func TestRestoreNeedsFreeDiskSpace(t *testing.T) {
	s, _ := openTestStore(t)
	ctx := context.Background()
	serverID := "srv-space"
	seedBackupServer(t, s, serverID)
	level := filepath.Join(s.serverDataDir(serverID), "world", "level.dat")
	if err := os.MkdirAll(filepath.Dir(level), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(level, []byte("snapshot"), 0o644); err != nil {
		t.Fatal(err)
	}
	archivePath, err := s.archiveWorld(ctx, serverID, s.backupDir, false)
	if err != nil {
		t.Fatalf("archive: %v", err)
	}
	defer os.Remove(archivePath)
	if err = os.WriteFile(level, []byte("current"), 0o644); err != nil {
		t.Fatal(err)
	}

	s.freeSpace = func(string) (int64, error) { return restoreReserve + 4, nil }
	err = s.extractWorld(ctx, serverID, archivePath)
	if !errors.Is(err, ErrInsufficientSpace) || !strings.Contains(err.Error(), "free on the server disk") {
		t.Fatalf("expected insufficient space error, got %v", err)
	}
	if data, _ := os.ReadFile(level); string(data) != "current" {
		t.Fatalf("failed restore changed server files: %q", data)
	}
	entries, err := os.ReadDir(filepath.Join(s.dataDir, "servers"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".mcm-") {
			t.Fatalf("failed restore left %s behind", entry.Name())
		}
	}

	archive, err := os.ReadFile(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.UploadBackup(ctx, serverID, "too-big", bytes.NewReader(archive), int64(len(archive)), "local"); !errors.Is(err, ErrInsufficientSpace) {
		t.Fatalf("expected upload to be rejected for free space, got %v", err)
	}

	s.freeSpace = func(string) (int64, error) { return restoreReserve + 1<<20, nil }
	if err = s.extractWorld(ctx, serverID, archivePath); err != nil {
		t.Fatalf("restore with enough space: %v", err)
	}
	if data, _ := os.ReadFile(level); string(data) != "snapshot" {
		t.Fatalf("restored data mismatch: %q", data)
	}
}
