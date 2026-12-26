//go:build unix

package servers

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// finishes fails the test instead of hanging it when fn blocks on a FIFO.
func finishes(t *testing.T, what string, fn func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("%s hung on a FIFO", what)
	}
}

func makeFIFO(t *testing.T, path string) {
	t.Helper()
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestServerFileReadsDoNotBlockOnFIFO(t *testing.T) {
	s, id := newCopySource(t)
	dir := s.dataPath(id)
	makeFIFO(t, filepath.Join(dir, "server.properties"))
	makeFIFO(t, filepath.Join(dir, ".mcm_state"))

	finishes(t, "readRCONConfig", func() {
		if _, err := s.readRCONConfig(id); err == nil {
			t.Error("readRCONConfig accepted a FIFO")
		}
	})
	finishes(t, "worldProperties", func() {
		if _, err := s.worldProperties(id); err == nil {
			t.Error("worldProperties accepted a FIFO")
		}
	})
	finishes(t, "setActiveWorld", func() {
		if err := s.setActiveWorld(id, WorldInput{Name: "world"}); err == nil {
			t.Error("setActiveWorld accepted a FIFO")
		}
	})
	finishes(t, "pendingInitialState", func() {
		s.pendingInitialState(id, Server{ServerType: "paper"})
	})
}

func TestReadRCONConfigStaysInServerDirectory(t *testing.T) {
	s, id := newCopySource(t)
	dir := s.dataPath(id)
	outside := filepath.Join(t.TempDir(), "props")
	content := []byte("enable-rcon=true\nrcon.password=secret\n")
	if err := os.WriteFile(outside, content, 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "server.properties")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if cfg, err := s.readRCONConfig(id); err == nil || cfg.Password != "" {
		t.Fatalf("followed a link out of the server directory: %+v, %v", cfg, err)
	}

	// A link to another file of the same server keeps working.
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "shared.properties"), content, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("shared.properties", link); err != nil {
		t.Fatal(err)
	}
	if cfg, err := s.readRCONConfig(id); err != nil || cfg.Password != "secret" {
		t.Fatalf("contained link: %+v, %v", cfg, err)
	}
}

func TestReadRCONConfigLimitsSize(t *testing.T) {
	s, id := newCopySource(t)
	path := filepath.Join(s.dataPath(id), "server.properties")
	if err := os.WriteFile(path, bytes.Repeat([]byte("#"), int(maxEditBytes)+1), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.readRCONConfig(id); !errors.Is(err, ErrReadTooLarge) {
		t.Fatalf("err = %v, want ErrReadTooLarge", err)
	}
}
