package backups

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mcm-panel/mcm/internal/storage"
)

func openDestinationStore(t *testing.T) *Store {
	t.Helper()
	s, _ := openTestStore(t)
	// Test directories are often on tmpfs or a container's overlay.
	s.filesystem = func(string) (storage.Filesystem, error) { return storage.Filesystem{Type: "ext4"}, nil }
	return s
}

func TestChosenDestinationLifecycle(t *testing.T) {
	s := openDestinationStore(t)
	ctx := context.Background()
	const id = "server"
	world := writeTestWorld(t, s, id, "original")
	before, err := s.Backup(ctx, id, "before", "local")
	if err != nil {
		t.Fatal(err)
	}
	drive := storage.ResolvePath(t.TempDir())
	first, second := filepath.Join(drive, "first"), filepath.Join(drive, "second")
	if err := s.SetDestination(ctx, first+"/"); err != nil {
		t.Fatal(err)
	}
	d, err := s.Destination(ctx)
	if err != nil || d.Path != first || !d.Custom || d.Error != "" || d.DefaultPath != storage.ResolvePath(s.backupDir) {
		t.Fatalf("destination = %+v, %v", d, err)
	}
	onFirst, err := s.Backup(ctx, id, "first", "local")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(archivePath(first, id, onFirst.ID)); err != nil {
		t.Fatalf("archive missing from chosen drive: %v", err)
	}
	assertNoStagedArchives(t, first)
	if err := s.SetDestination(ctx, second); err != nil {
		t.Fatal(err)
	}
	payload, err := os.ReadFile(archivePath(first, id, onFirst.ID))
	if err != nil {
		t.Fatal(err)
	}
	onSecond, err := s.UploadBackup(ctx, id, "second", bytes.NewReader(payload), int64(len(payload)), "local")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(archivePath(second, id, onSecond.ID)); err != nil {
		t.Fatalf("upload missing from chosen drive: %v", err)
	}
	if err := s.SetDestination(ctx, ""); err != nil {
		t.Fatal(err)
	}
	if d, err := s.Destination(ctx); err != nil || d.Custom || d.Path != d.DefaultPath {
		t.Fatalf("destination was not reset: %+v, %v", d, err)
	}

	// Every archive stays usable after the destination changes.
	for _, b := range []*Backup{before, onFirst, onSecond} {
		writeTestWorld(t, s, id, "changed")
		if err := s.Restore(ctx, b.ID); err != nil {
			t.Fatalf("restore %s: %v", b.Name, err)
		}
		if data, err := os.ReadFile(world); err != nil || string(data) != "original" {
			t.Fatalf("restore %s = %q, %v", b.Name, data, err)
		}
	}
	if err := s.Delete(ctx, onFirst.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(archivePath(first, id, onFirst.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("deleted archive remains: %v", err)
	}
}

func TestDisconnectedDestinationKeepsRecordsAndSystemDiskClean(t *testing.T) {
	s := openDestinationStore(t)
	ctx := context.Background()
	const id = "server"
	writeTestWorld(t, s, id, "world")
	drive := storage.ResolvePath(t.TempDir())
	dir, unplugged := filepath.Join(drive, "mcm"), filepath.Join(drive, "unplugged")
	if err := s.SetDestination(ctx, dir); err != nil {
		t.Fatal(err)
	}
	b, err := s.Backup(ctx, id, "saved", "local")
	if err != nil {
		t.Fatal(err)
	}
	// An empty folder remains where the drive was mounted.
	if err := os.Rename(dir, unplugged); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if d, err := s.Destination(ctx); err != nil || d.Error == "" {
		t.Fatalf("missing drive not reported: %+v, %v", d, err)
	}
	failed, err := s.Backup(ctx, id, "missed", "local")
	if !errors.Is(err, ErrDestinationUnavailable) || failed == nil || failed.Status != StatusFailed {
		t.Fatalf("backup without the drive = %+v, %v", failed, err)
	}
	if p := s.GetProgress(id); p == nil || p.Stage != "failed" {
		t.Fatalf("failure not reported: %+v", p)
	}
	if _, err := s.UploadBackup(ctx, id, "upload", strings.NewReader("x"), 1, "local"); !errors.Is(err, ErrDestinationUnavailable) {
		t.Fatalf("upload without the drive: %v", err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatalf("wrote under the missing drive: %v, %v", entries, err)
	}
	if err := s.Delete(ctx, b.ID); !errors.Is(err, ErrDestinationUnavailable) {
		t.Fatalf("delete without the drive: %v", err)
	}
	if _, err := s.Get(ctx, b.ID); err != nil {
		t.Fatalf("record lost while the drive was missing: %v", err)
	}
	if _, _, _, err := s.OpenBackup(ctx, b.ID); !errors.Is(err, ErrDestinationUnavailable) {
		t.Fatalf("download without the drive: %v", err)
	}
	if err := s.Delete(ctx, failed.ID); err != nil {
		t.Fatalf("failed backup has no archive to protect: %v", err)
	}

	// The same drive can come back on a different mount point.
	if err := s.SetDestination(ctx, unplugged); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete(ctx, b.ID); err != nil {
		t.Fatalf("delete after reconnecting: %v", err)
	}
	if _, err := os.Stat(archivePath(unplugged, id, b.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("archive remains after deletion: %v", err)
	}
}

func TestSetDestinationRejectsUnusableFolders(t *testing.T) {
	s := openDestinationStore(t)
	ctx := context.Background()
	writeTestWorld(t, s, "server", "world")
	base := storage.ResolvePath(t.TempDir())
	file := filepath.Join(base, "file")
	if err := os.WriteFile(file, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	dangling := filepath.Join(base, "dangling")
	if err := os.Symlink(filepath.Join(base, "gone"), dangling); err != nil {
		t.Fatal(err)
	}
	linked := filepath.Join(base, "linked")
	if err := os.Symlink(s.serverDataDir("server"), linked); err != nil {
		t.Fatal(err)
	}
	paths := map[string]string{
		"relative":         "backups/mcm",
		"missing parent":   filepath.Join(base, "unmounted", "mcm"),
		"file":             file,
		"dangling link":    dangling,
		"server data":      filepath.Join(s.serverDataDir("server"), "archives"),
		"linked data":      linked,
		"below a link":     filepath.Join(linked, "archives"),
		"servers folder":   filepath.Join(s.dataDir, "servers"),
		"null in a path":   base + "/a\x00b",
		"parent traversal": "../backups",
	}
	for name, path := range paths {
		if err := s.SetDestination(ctx, path); !errors.Is(err, ErrInvalidDestination) {
			t.Errorf("%s: %q accepted or misreported: %v", name, path, err)
		}
	}
	for _, path := range []string{filepath.Join(base, "unmounted"), filepath.Join(s.serverDataDir("server"), "archives")} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("rejected folder was created: %s", path)
		}
	}
	boot, link := filepath.Join(base, "boot"), filepath.Join(base, "to-boot")
	if err := os.Mkdir(boot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(boot, link); err != nil {
		t.Fatal(err)
	}
	s.filesystem = func(dir string) (storage.Filesystem, error) {
		return storage.Filesystem{Type: "vfat", Boot: strings.HasPrefix(dir, boot)}, nil
	}
	for _, path := range []string{filepath.Join(boot, "mcm"), filepath.Join(boot, "missing", "mcm"), filepath.Join(link, "mcm")} {
		if err := s.SetDestination(ctx, path); !errors.Is(err, ErrInvalidDestination) || !strings.Contains(err.Error(), "boot partition") {
			t.Errorf("boot partition %s: %v", path, err)
		}
	}
	if entries, err := os.ReadDir(boot); err != nil || len(entries) != 0 {
		t.Errorf("wrote to the boot partition: %v, %v", entries, err)
	}
	s.filesystem = func(string) (storage.Filesystem, error) {
		return storage.Filesystem{Type: "tmpfs", Volatile: true}, nil
	}
	if err := s.SetDestination(ctx, filepath.Join(base, "temporary")); !errors.Is(err, ErrInvalidDestination) {
		t.Errorf("temporary storage accepted: %v", err)
	}
	if d, err := s.Destination(ctx); err != nil || d.Custom {
		t.Fatalf("rejected destination was saved: %+v, %v", d, err)
	}
	if err := s.SetDestination(ctx, s.backupDir); err != nil {
		t.Fatal(err)
	}
	if d, err := s.Destination(ctx); err != nil || d.Custom {
		t.Fatalf("default folder stored as a custom destination: %+v, %v", d, err)
	}
}
