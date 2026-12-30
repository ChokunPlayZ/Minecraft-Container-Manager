package storage

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func moveRoot(t *testing.T) (string, *os.Root) {
	t.Helper()
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { root.Close() })
	return dir, root
}

func putFile(t *testing.T, dir, rel, content string, mode os.FileMode) {
	t.Helper()
	full := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(full, mode); err != nil {
		t.Fatal(err)
	}
}

func wantFile(t *testing.T, dir, rel, content string) {
	t.Helper()
	got, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
	if err != nil || string(got) != content {
		t.Fatalf("%s: %q %v, want %q", rel, got, err, content)
	}
}

func TestCopyTreeKeepsMetadata(t *testing.T) {
	dir, root := moveRoot(t)
	putFile(t, dir, "scripts/run.sh", "#!/bin/sh", 0750)
	stamp := time.Date(2024, 3, 1, 12, 0, 0, 0, time.UTC)
	if err := os.Chtimes(filepath.Join(dir, "scripts/run.sh"), stamp, stamp); err != nil {
		t.Fatal(err)
	}
	if err := CopyTree(context.Background(), root, "scripts", root, "copy"); err != nil {
		t.Fatal(err)
	}
	wantFile(t, dir, "copy/run.sh", "#!/bin/sh")
	wantFile(t, dir, "scripts/run.sh", "#!/bin/sh")
	info, err := os.Stat(filepath.Join(dir, "copy/run.sh"))
	if err != nil || info.Mode().Perm() != 0750 || !info.ModTime().Equal(stamp) {
		t.Fatalf("metadata: %v %v", info, err)
	}
}

func TestMoveAndCopyNeverReplace(t *testing.T) {
	dir, root := moveRoot(t)
	putFile(t, dir, "a.txt", "a", 0644)
	putFile(t, dir, "b.txt", "b", 0644)
	if err := os.Mkdir(filepath.Join(dir, "empty"), 0755); err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{"b.txt", "empty"} {
		for name, operation := range map[string]func(context.Context, *os.Root, string, *os.Root, string) error{"move": Move, "copy": CopyTree} {
			if err := operation(context.Background(), root, "a.txt", root, target); !errors.Is(err, ErrExists) {
				t.Errorf("%s onto %s: %v", name, target, err)
			}
		}
	}
	wantFile(t, dir, "a.txt", "a")
	wantFile(t, dir, "b.txt", "b")
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 3 {
		t.Fatalf("staged files left behind: %v %v", entries, err)
	}
}

func TestCopyTreeRejectsLinksAndLeavesNothing(t *testing.T) {
	dir, root := moveRoot(t)
	putFile(t, dir, "config/a.txt", "a", 0644)
	if err := os.Symlink("/etc/passwd", filepath.Join(dir, "config/link")); err != nil {
		t.Skip("symlinks unavailable")
	}
	if err := CopyTree(context.Background(), root, "config", root, "copy"); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("copied a link: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := CopyTree(ctx, root, "config/a.txt", root, "b.txt"); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled copy: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("partial copy left behind: %v %v", entries, err)
	}
}

func TestReplaceKeepsPermissions(t *testing.T) {
	dir, root := moveRoot(t)
	putFile(t, dir, "start.sh", "old", 0750)
	if _, err := Replace(context.Background(), root, "start.sh", strings.NewReader("new"), 100, 0644); err != nil {
		t.Fatal(err)
	}
	wantFile(t, dir, "start.sh", "new")
	info, err := os.Stat(filepath.Join(dir, "start.sh"))
	if err != nil || info.Mode().Perm() != 0750 {
		t.Fatalf("mode: %v %v", info.Mode(), err)
	}
}
