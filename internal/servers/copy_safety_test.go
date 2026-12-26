//go:build unix

package servers

import (
	"context"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mcm-panel/mcm/internal/db"
	"github.com/mcm-panel/mcm/internal/ports"
)

func newCopySource(t *testing.T) (*Store, string) {
	t.Helper()
	dir := t.TempDir()
	handle, err := db.Open(filepath.Join(dir, "mcm.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { handle.Close() })
	s := &Store{db: handle.DB, ports: ports.NewPool(handle.DB, 25600, 25620), dataDir: dir}
	id := uuid.NewString()
	insertServerForConsoleCmd(t, handle, id, StateStopped)
	if err := os.MkdirAll(s.dataPath(id), 0o755); err != nil {
		t.Fatal(err)
	}
	return s, id
}

func TestCopySkipsLinksAndSpecialFiles(t *testing.T) {
	s, id := newCopySource(t)
	src := s.dataPath(id)
	outside := t.TempDir()
	// A level-name read through the link would exclude the "secretname" directory.
	for name, content := range map[string]string{"secret": "panel-secret", "props": "level-name=secretname\n"} {
		if err := os.WriteFile(filepath.Join(outside, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(src, "secretname"), 0o755); err != nil {
		t.Fatal(err)
	}
	for name, mode := range map[string]os.FileMode{"secretname/keep.txt": 0o644, "start.sh": 0o700} {
		if err := os.WriteFile(filepath.Join(src, name), []byte("data"), mode); err != nil {
			t.Fatal(err)
		}
	}
	for link, target := range map[string]string{
		"leak.txt":          filepath.Join(outside, "secret"),
		"leakdir":           outside,
		"server.properties": filepath.Join(outside, "props"),
		"inside.txt":        "start.sh",
	} {
		if err := os.Symlink(target, filepath.Join(src, link)); err != nil {
			t.Fatal(err)
		}
	}

	includeWorld := false
	copied, err := s.Copy(context.Background(), id, CopyInput{Name: "copy", IncludeWorld: &includeWorld})
	if err != nil {
		t.Fatalf("Copy: %v", err)
	}

	dst := s.dataPath(copied.ID)
	var files []string
	if err := filepath.WalkDir(dst, func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			rel, _ := filepath.Rel(dst, p)
			files = append(files, filepath.ToSlash(rel))
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if len(files) != 2 || files[0] != "secretname/keep.txt" || files[1] != "start.sh" {
		t.Fatalf("copied files = %v", files)
	}
	info, err := os.Stat(filepath.Join(dst, "start.sh"))
	if err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("start.sh permissions = %v, %v", info, err)
	}
	f, err := os.Open(filepath.Join(dst, "start.sh"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if data, _ := io.ReadAll(f); string(data) != "data" {
		t.Fatalf("start.sh = %q", data)
	}
}

func TestCopyKeepsNamesWithBackslashes(t *testing.T) {
	s, id := newCopySource(t)
	name := filepath.Join("plugins", `a\b.yml`)
	if err := os.Mkdir(filepath.Join(s.dataPath(id), "plugins"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(s.dataPath(id), name), []byte("data"), 0o644); err != nil {
		t.Fatal(err)
	}
	srv, err := s.Copy(context.Background(), id, CopyInput{Name: "copy"})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(s.dataPath(srv.ID), name)); err != nil || string(got) != "data" {
		t.Fatalf("copied file = %q, %v", got, err)
	}
}

func TestCopySkipsFIFO(t *testing.T) {
	s, id := newCopySource(t)
	if err := syscall.Mkfifo(filepath.Join(s.dataPath(id), "pipe"), 0o600); err != nil {
		t.Fatal(err)
	}
	type result struct {
		srv Server
		err error
	}
	done := make(chan result, 1)
	go func() {
		srv, err := s.Copy(context.Background(), id, CopyInput{Name: "copy"})
		done <- result{srv, err}
	}()
	select {
	case got := <-done:
		if got.err != nil {
			t.Fatalf("Copy: %v", got.err)
		}
		if _, err := os.Lstat(filepath.Join(s.dataPath(got.srv.ID), "pipe")); !os.IsNotExist(err) {
			t.Fatalf("FIFO was copied: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("copy hung on a FIFO")
	}
}

func TestCopyWaitsForSourceAndPortLocks(t *testing.T) {
	s, id := newCopySource(t)
	copyServer := func() error {
		_, err := s.Copy(context.Background(), id, CopyInput{Name: "copy"})
		return err
	}
	t.Run("source data", func(t *testing.T) {
		assertWaitsFor(t, s.lockWorld(id, true), copyServer)
	})
	t.Run("port allocation", func(t *testing.T) {
		s.portConfigMu.Lock()
		assertWaitsFor(t, s.portConfigMu.Unlock, copyServer)
	})
}
