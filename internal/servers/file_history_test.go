package servers

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func versionTexts(t *testing.T, s *Store, rel string) []string {
	t.Helper()
	versions, err := s.ListFileVersions(context.Background(), "one", rel)
	if err != nil {
		t.Fatal(err)
	}
	texts := []string{}
	for _, v := range versions {
		content, err := s.ReadFileVersion(context.Background(), "one", rel, v.ID)
		if err != nil {
			t.Fatal(err)
		}
		if content.Revision != v.Revision || int64(len(content.Content)) != v.SizeBytes || v.SavedAt.IsZero() {
			t.Fatalf("version metadata: %+v %+v", v, content)
		}
		texts = append(texts, content.Content)
	}
	return texts
}

func wantVersions(t *testing.T, s *Store, rel string, want ...string) {
	t.Helper()
	if got := versionTexts(t, s, rel); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("versions of %s: %q, want %q", rel, got, want)
	}
}

func TestFileHistoryRecordsSavesAndExternalChanges(t *testing.T) {
	s := worldStore(t)
	worldPut(t, s, "config/a.yml", []byte("original"))
	save := func(content string) {
		t.Helper()
		if _, err := s.WriteFileContent("one", "config/a.yml", content); err != nil {
			t.Fatal(err)
		}
	}
	save("first")
	save("first") // an identical save adds nothing
	wantVersions(t, s, "config/a.yml", "first", "original")
	worldPut(t, s, "config/a.yml", []byte("game server rewrite"))
	save("second")
	wantVersions(t, s, "config/a.yml", "second", "game server rewrite", "first", "original")

	versions, err := s.ListFileVersions(context.Background(), "one", "config/a.yml")
	if err != nil || !versions[0].Current || versions[1].Current {
		t.Fatalf("current marker: %+v %v", versions, err)
	}
	// History belongs to one path and one server.
	if _, err = s.ReadFileVersion(context.Background(), "one", "config/b.yml", versions[0].ID); !errors.Is(err, ErrPathNotFound) {
		t.Fatalf("version read through another path: %v", err)
	}
	for _, rel := range []string{"../one/config/a.yml", "/etc/passwd", "."} {
		if _, err = s.ListFileVersions(context.Background(), "one", rel); !errors.Is(err, ErrInvalidPath) {
			t.Errorf("history of %q: %v", rel, err)
		}
	}
	if err = filepath.WalkDir(s.dataPath("one"), func(name string, _ os.DirEntry, err error) error {
		if strings.Contains(name, "history") || strings.Contains(name, "trash") {
			t.Errorf("panel data inside the container mount: %s", name)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func TestFileHistoryFollowsRenamesAndMoves(t *testing.T) {
	s := worldStore(t)
	for _, content := range []string{"one", "two"} {
		if _, err := s.WriteFileContent("one", "config/a.yml", content); err != nil {
			t.Fatal(err)
		}
	}
	// A sibling sharing the folder's name as a prefix must stay behind.
	if _, err := s.WriteFileContent("one", "config2/a.yml", "other"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Rename("one", "config", "settings"); err != nil {
		t.Fatal(err)
	}
	wantVersions(t, s, "settings/a.yml", "two", "one")
	wantVersions(t, s, "config/a.yml")
	wantVersions(t, s, "config2/a.yml", "other")
	if _, err := s.Mkdir("one", "archive"); err != nil {
		t.Fatal(err)
	}
	moved, err := s.TransferFiles(context.Background(), "one", TransferInput{Paths: []string{"settings/a.yml"}, Dest: "archive", Name: "b.yml", OnConflict: ConflictFail}, true)
	if err != nil || moved[0].Err != nil {
		t.Fatal(moved, err)
	}
	wantVersions(t, s, "archive/b.yml", "two", "one")
}

func TestFileHistoryPrunesOldVersions(t *testing.T) {
	s := worldStore(t)
	for i := range maxFileVersions + 5 {
		if _, err := s.WriteFileContent("one", "a.txt", fmt.Sprintf("save %d", i)); err != nil {
			t.Fatal(err)
		}
	}
	texts := versionTexts(t, s, "a.txt")
	if len(texts) != maxFileVersions || texts[0] != fmt.Sprintf("save %d", maxFileVersions+4) {
		t.Fatalf("kept %d versions, newest %q", len(texts), texts[0])
	}
	blobs, err := os.ReadDir(filepath.Join(s.dataDir, fileHistoryDir, "one"))
	if err != nil || len(blobs) != maxFileVersions {
		t.Fatalf("kept %d blobs: %v", len(blobs), err)
	}
}

func TestFileHistoryRejectsDamagedVersions(t *testing.T) {
	s := worldStore(t)
	if _, err := s.WriteFileContent("one", "a.txt", "saved"); err != nil {
		t.Fatal(err)
	}
	versions, err := s.ListFileVersions(context.Background(), "one", "a.txt")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(s.dataDir, fileHistoryDir, "one", versions[0].Revision), []byte("tampered"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = s.ReadFileVersion(context.Background(), "one", "a.txt", versions[0].ID); err == nil {
		t.Fatal("damaged version returned")
	}
}

// Losing history must not be a side effect of saving.
func TestSaveStopsWhenPreviousVersionCannotBeKept(t *testing.T) {
	s := worldStore(t)
	worldPut(t, s, "a.txt", []byte("precious"))
	if err := os.WriteFile(filepath.Join(s.dataDir, fileHistoryDir), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.WriteFileContent("one", "a.txt", "edit"); err == nil {
		t.Fatal("saved without keeping the previous version")
	}
	wantItem(t, s, "a.txt", "precious")
}

func TestSaveKeepsExecutableModeAndRejectsBinary(t *testing.T) {
	s := worldStore(t)
	worldPut(t, s, "start.sh", []byte("#!/bin/sh\r\n"))
	full := filepath.Join(s.dataPath("one"), "start.sh")
	if err := os.Chmod(full, 0755); err != nil {
		t.Fatal(err)
	}
	opened, err := s.ReadFileSnapshot("one", "start.sh")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.WriteFileContent("one", "start.sh", "#!/bin/sh\r\necho hi\r\n", opened.Revision); err != nil {
		t.Fatal(err)
	}
	wantItem(t, s, "start.sh", "#!/bin/sh\r\necho hi\r\n")
	if info, err := os.Stat(full); err != nil || info.Mode().Perm() != 0755 {
		t.Fatalf("mode changed: %v %v", info.Mode(), err)
	}
	for name, data := range map[string]string{"latin1.txt": "caf\xe9", "nul.txt": "a\x00b"} {
		worldPut(t, s, name, []byte(data))
		if _, err = s.ReadFileSnapshot("one", name); !errors.Is(err, ErrNotText) {
			t.Errorf("opened %s: %v", name, err)
		}
		if _, err = s.WriteFileContent("one", name, "text", fileRevision(data)); !errors.Is(err, ErrNotText) {
			t.Errorf("replaced %s: %v", name, err)
		}
		wantItem(t, s, name, data)
	}
}

func TestPropertiesDetectChangesFromFileEditor(t *testing.T) {
	s := worldStore(t)
	if _, err := s.SaveProperties("one", "motd=a\n", ""); err != nil {
		t.Fatal(err)
	}
	opened, err := s.GetProperties("one")
	if err != nil || opened.Revision == "" {
		t.Fatalf("%+v %v", opened, err)
	}
	if _, err = s.WriteFileContent("one", "server.properties", "motd=b\n", opened.Revision); err != nil {
		t.Fatal(err)
	}
	var conflict *FileConflictError
	if _, err = s.SaveProperties("one", "motd=c\n", opened.Revision); !errors.As(err, &conflict) || conflict.Current.Content != "motd=b\n" {
		t.Fatalf("stale properties save: %v", err)
	}
	saved, err := s.SaveProperties("one", "motd=c\n", conflict.Current.Revision)
	if err != nil || saved.Revision == conflict.Current.Revision {
		t.Fatalf("%+v %v", saved, err)
	}
	if _, err = s.SaveProperties("one", "motd=d\n"); err != nil {
		t.Fatalf("callers without a revision must keep working: %v", err)
	}
}

func TestUnrevisionedFileSaveRejectsUnsupportedContent(t *testing.T) {
	s := worldStore(t)
	for _, tc := range []struct {
		name, before, replacement string
		want                      error
	}{
		{"oversized", strings.Repeat("x", int(maxEditBytes)+1), "valid", ErrReadTooLarge},
		{"binary", "a\x00b", "valid", ErrNotText},
		{"binary replacement", "valid", "a\x00b", ErrNotText},
	} {
		t.Run(tc.name, func(t *testing.T) {
			worldPut(t, s, "a.txt", []byte(tc.before))
			if _, err := s.WriteFileContent("one", "a.txt", tc.replacement); !errors.Is(err, tc.want) {
				t.Fatalf("unrevisioned save: %v, want %v", err, tc.want)
			}
			if got, err := os.ReadFile(filepath.Join(s.dataPath("one"), "a.txt")); err != nil || string(got) != tc.before {
				t.Fatalf("original file changed: size %d, read error %v", len(got), err)
			}
			if got := versionTexts(t, s, "a.txt"); len(got) != 0 {
				t.Fatalf("unexpected history: %v", got)
			}
		})
	}
}
