//go:build unix

package servers

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// swapWriter runs swap once, when the export first produces output.
type swapWriter struct {
	bytes.Buffer
	swap func()
}

func (w *swapWriter) Write(p []byte) (int, error) {
	if w.swap != nil {
		w.swap()
		w.swap = nil
	}
	return w.Buffer.Write(p)
}

func TestExportDoesNotFollowEntriesSwappedDuringWalk(t *testing.T) {
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("panel-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Each case replaces "z-target" after the walk has listed it.
	cases := map[string]struct {
		dir  bool
		swap func(t *testing.T, path string)
	}{
		"file for link": {swap: func(t *testing.T, path string) {
			if err := os.Symlink(filepath.Join(outside, "secret.txt"), path); err != nil {
				t.Error(err)
			}
		}},
		"file for FIFO": {swap: makeFIFO},
		"directory for link": {dir: true, swap: func(t *testing.T, path string) {
			if err := os.Symlink(outside, path); err != nil {
				t.Error(err)
			}
		}},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			s, id := newCopySource(t)
			dir := s.dataPath(id)
			// Incompressible, so output flows while the walk is still on it.
			large := make([]byte, 1<<20)
			if _, err := rand.Read(large); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "a-large"), large, 0o644); err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(dir, "z-target")
			var err error
			if tc.dir {
				err = os.Mkdir(target, 0o755)
			} else {
				err = os.WriteFile(target, []byte("data"), 0o644)
			}
			if err != nil {
				t.Fatal(err)
			}

			out := &swapWriter{swap: func() {
				if err := os.Rename(target, filepath.Join(t.TempDir(), "moved")); err != nil {
					t.Error(err)
				}
				tc.swap(t, target)
			}}
			finishes(t, "Export", func() { err = s.Export(context.Background(), id, out) })
			if err == nil {
				t.Error("Export accepted a swapped entry")
			}
			zr, zipErr := zip.NewReader(bytes.NewReader(out.Bytes()), int64(out.Len()))
			if zipErr != nil {
				return
			}
			for _, member := range zr.File {
				if strings.Contains(member.Name, "secret") {
					t.Errorf("archive contains %s", member.Name)
				}
				rc, err := member.Open()
				if err != nil {
					continue
				}
				data, _ := io.ReadAll(rc)
				rc.Close()
				if bytes.Contains(data, []byte("panel-secret")) {
					t.Errorf("%s holds a file from outside the server directory", member.Name)
				}
			}
		})
	}
}

func TestExportKeepsNamesAndModes(t *testing.T) {
	s, id := newCopySource(t)
	dir := s.dataPath(id)
	if err := os.Mkdir(filepath.Join(dir, "plugins"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{`plugins/a\b.yml`, "start.sh"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("data"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	var out bytes.Buffer
	if err := s.Export(context.Background(), id, &out); err != nil {
		t.Fatal(err)
	}
	zr, err := zip.NewReader(bytes.NewReader(out.Bytes()), int64(out.Len()))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, member := range zr.File {
		names = append(names, member.Name)
		if member.Name == "start.sh" && member.Mode().Perm() != 0o700 {
			t.Errorf("start.sh mode = %v", member.Mode())
		}
	}
	want := []string{exportManifestName, "plugins/", `plugins/a\b.yml`, "start.sh"}
	if strings.Join(names, "|") != strings.Join(want, "|") {
		t.Fatalf("members = %v, want %v", names, want)
	}
}
