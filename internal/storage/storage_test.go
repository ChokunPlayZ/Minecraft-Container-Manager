package storage

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type failedRead struct{}

func (failedRead) Read(p []byte) (int, error) {
	copy(p, "partial")
	return 7, errors.New("interrupted upload")
}

func TestWritePreservesPreviousBytesOnFailure(t *testing.T) {
	root, err := OpenServer(t.TempDir(), "server")
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err = root.WriteFile("config.txt", []byte("previous"), 0644); err != nil {
		t.Fatal(err)
	}
	for _, reader := range []interface{ Read([]byte) (int, error) }{failedRead{}, strings.NewReader(strings.Repeat("x", 20))} {
		if _, err = Write(context.Background(), root, "config.txt", reader, 10, 0644); err == nil {
			t.Fatal("accepted failed/oversized upload")
		}
		content, _ := root.ReadFile("config.txt")
		if string(content) != "previous" {
			t.Fatal("previous bytes lost")
		}
	}
}
func TestRootRejectsUnsafeIDsAndSymlinks(t *testing.T) {
	dir := t.TempDir()
	for _, id := range []string{"..", "a/b", "a\\b", "%2e%2e", "."} {
		if root, err := OpenServer(dir, id); err == nil {
			root.Close()
			t.Fatalf("accepted %q", id)
		}
	}
	root, err := OpenServer(dir, "server")
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	outside := t.TempDir()
	if err = os.WriteFile(filepath.Join(outside, "secret"), []byte("private"), 0644); err != nil {
		t.Fatal(err)
	}
	if err = root.Symlink(outside, "link"); err != nil {
		t.Fatal(err)
	}
	if _, err = OpenRegular(root, "link/secret"); err == nil {
		t.Fatal("read outside root")
	}
	if _, err = Write(context.Background(), root, "link/secret", strings.NewReader("changed"), 100, 0644); err == nil {
		t.Fatal("wrote outside root")
	}
	content, _ := os.ReadFile(filepath.Join(outside, "secret"))
	if string(content) != "private" {
		t.Fatal("outside data changed")
	}
}
func TestPublishRollsBackDirectoryAndFiles(t *testing.T) {
	root, err := OpenServer(t.TempDir(), "server")
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	root.MkdirAll("libraries/old", 0755)
	root.WriteFile("libraries/old/library.jar", []byte("old"), 0644)
	root.MkdirAll("stage/libraries/new", 0755)
	root.WriteFile("stage/libraries/new/library.jar", []byte("new"), 0644)
	undo, finish, err := PublishTree(root, "stage", []string{"libraries"})
	if err != nil {
		t.Fatal(err)
	}
	if err = undo(); err != nil {
		t.Fatal(err)
	}
	defer finish()
	data, err := root.ReadFile("libraries/old/library.jar")
	if err != nil || string(data) != "old" {
		t.Fatalf("rollback lost old tree: %s %v", data, err)
	}
	if _, err = root.Stat("libraries/new/library.jar"); !os.IsNotExist(err) {
		t.Fatal("rollback kept new file")
	}
}

func tarGz(t *testing.T, name, content string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0644, Size: int64(len(content)), Typeflag: tar.TypeReg}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write([]byte(content)); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestExtractTarGzStopsAtCallerLimit(t *testing.T) {
	archive := tarGz(t, "world/region.mca", "0123456789")
	root, err := OpenServer(t.TempDir(), "server")
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err = ExtractTarGz(context.Background(), bytes.NewReader(archive), root, 9); !errors.Is(err, ErrArchiveTooLarge) {
		t.Fatalf("expected ErrArchiveTooLarge, got %v", err)
	}
	if _, err = root.Stat("world/region.mca"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("oversized member was written: %v", err)
	}
	if err = ExtractTarGz(context.Background(), bytes.NewReader(archive), root, 10); err != nil {
		t.Fatalf("archive at the limit: %v", err)
	}
	if err = ExtractTarGz(context.Background(), bytes.NewReader(archive), nil, math.MaxInt64); err != nil {
		t.Fatalf("unbounded validation: %v", err)
	}
}

func TestCopyAcceptsUnboundedLimit(t *testing.T) {
	var out bytes.Buffer
	n, err := Copy(context.Background(), &out, strings.NewReader("backup"), math.MaxInt64)
	if err != nil || n != 6 || out.String() != "backup" {
		t.Fatalf("Copy = %d, %q, %v", n, out.String(), err)
	}
}
