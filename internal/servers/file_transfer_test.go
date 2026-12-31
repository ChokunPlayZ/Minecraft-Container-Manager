package servers

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/mcm-panel/mcm/internal/storage"
)

func wantItem(t *testing.T, s *Store, rel, want string) {
	t.Helper()
	got, err := os.ReadFile(filepath.Join(s.dataPath("one"), filepath.FromSlash(rel)))
	if err != nil || string(got) != want {
		t.Fatalf("%s: %q %v, want %q", rel, got, err, want)
	}
}

func wantMissing(t *testing.T, s *Store, rel string) {
	t.Helper()
	if _, err := os.Lstat(filepath.Join(s.dataPath("one"), filepath.FromSlash(rel))); !os.IsNotExist(err) {
		t.Fatalf("%s still exists: %v", rel, err)
	}
}

func transfer(t *testing.T, s *Store, move bool, policy ConflictPolicy, dest string, paths ...string) []FileOutcome {
	t.Helper()
	outcomes, err := s.TransferFiles(context.Background(), "one", TransferInput{Paths: paths, Dest: dest, OnConflict: policy}, move)
	if err != nil {
		t.Fatal(err)
	}
	return outcomes
}

func trashCount(t *testing.T, s *Store) int {
	t.Helper()
	entries, err := s.ListTrash(context.Background(), "one")
	if err != nil {
		t.Fatal(err)
	}
	return len(entries)
}

func TestTransferReportsEachItem(t *testing.T) {
	s := worldStore(t)
	worldPut(t, s, "a.txt", []byte("a"))
	worldPut(t, s, "b.txt", []byte("b"))
	worldPut(t, s, "dest/b.txt", []byte("existing"))
	got := transfer(t, s, true, ConflictFail, "dest", "a.txt", "b.txt", "missing.txt", "../secret")
	if got[0].Err != nil || got[0].Target != "dest/a.txt" {
		t.Fatalf("move: %+v", got[0])
	}
	if !errors.Is(got[1].Err, storage.ErrExists) || !errors.Is(got[2].Err, os.ErrNotExist) || !errors.Is(got[3].Err, ErrInvalidPath) {
		t.Fatalf("outcomes: %+v", got)
	}
	wantItem(t, s, "dest/a.txt", "a")
	wantItem(t, s, "dest/b.txt", "existing")
	wantItem(t, s, "b.txt", "b")
	wantMissing(t, s, "a.txt")
}

func TestTransferConflictPolicies(t *testing.T) {
	s := worldStore(t)
	worldPut(t, s, "a.tar.gz", []byte("new"))
	worldPut(t, s, "dest/a.tar.gz", []byte("old"))
	if got := transfer(t, s, false, ConflictKeepBoth, "dest", "a.tar.gz")[0]; got.Err != nil || got.Target != "dest/a.tar (2).gz" {
		t.Fatalf("keep both: %+v", got)
	}
	wantItem(t, s, "dest/a.tar.gz", "old")
	// Copying onto itself is how a file is duplicated.
	if got := transfer(t, s, false, ConflictKeepBoth, ".", "a.tar.gz")[0]; got.Err != nil {
		t.Fatalf("duplicate: %+v", got)
	}
	got := transfer(t, s, false, ConflictReplace, "dest", "a.tar.gz")[0]
	if got.Err != nil || got.ReplacedTrashID == "" {
		t.Fatalf("replace: %+v", got)
	}
	wantItem(t, s, "dest/a.tar.gz", "new")
	// The replaced file can be brought back.
	restored, err := s.RestoreTrash(context.Background(), "one", []string{got.ReplacedTrashID}, ConflictReplace)
	if err != nil || restored[0].Err != nil {
		t.Fatal(restored, err)
	}
	wantItem(t, s, "dest/a.tar.gz", "old")
}

func TestTransferRejectsOverlappingPaths(t *testing.T) {
	s := worldStore(t)
	worldPut(t, s, "a/a/file.txt", []byte("x"))
	for _, tc := range []struct {
		move         bool
		policy       ConflictPolicy
		dest, source string
	}{
		{true, ConflictFail, "a/a", "a"},
		{false, ConflictFail, "a/a", "a"},
		{true, ConflictReplace, ".", "a"},
		{false, ConflictReplace, ".", "a/a"}, // would replace its own parent
	} {
		if got := transfer(t, s, tc.move, tc.policy, tc.dest, tc.source)[0]; !errors.Is(got.Err, ErrInvalidPath) {
			t.Errorf("%+v: %v", tc, got.Err)
		}
	}
	wantItem(t, s, "a/a/file.txt", "x")
	if n := trashCount(t, s); n != 0 {
		t.Fatalf("trashed %d items", n)
	}
}

func TestFailedReplaceRestoresExistingItem(t *testing.T) {
	s := worldStore(t)
	worldPut(t, s, "config/real.txt", []byte("x"))
	worldPut(t, s, "dest/config", []byte("existing"))
	if err := os.Symlink("real.txt", filepath.Join(s.dataPath("one"), "config/link")); err != nil {
		t.Skip("symlinks unavailable")
	}
	got := transfer(t, s, false, ConflictReplace, "dest", "config")[0]
	if !errors.Is(got.Err, storage.ErrUnsafe) || got.ReplacedTrashID != "" {
		t.Fatalf("outcome: %+v", got)
	}
	wantItem(t, s, "dest/config", "existing")
	if n := trashCount(t, s); n != 0 {
		t.Fatalf("left %d items in the trash", n)
	}
}

func TestTransferStaysInsideServerFolder(t *testing.T) {
	s := worldStore(t)
	worldPut(t, s, "a.txt", []byte("a"))
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret"), []byte("s"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(s.dataPath("one"), "out")); err != nil {
		t.Skip("symlinks unavailable")
	}
	if _, err := s.TransferFiles(context.Background(), "one", TransferInput{Paths: []string{"a.txt"}, Dest: "out", OnConflict: ConflictFail}, true); err == nil {
		t.Fatal("moved through a symlink")
	}
	if got := transfer(t, s, false, ConflictFail, ".", "out/secret")[0]; got.Err == nil {
		t.Fatal("copied through a symlink")
	}
	trashed, err := s.TrashFiles(context.Background(), "one", []string{"out/secret", ".", ""})
	if err != nil {
		t.Fatal(err)
	}
	for _, got := range trashed {
		if got.Err == nil {
			t.Fatalf("trashed %q", got.Path)
		}
	}
	for _, name := range []string{"..", "a/b", `a\b`, "a\x00"} {
		if _, err := s.TransferFiles(context.Background(), "one", TransferInput{Paths: []string{"a.txt"}, Dest: ".", Name: name, OnConflict: ConflictFail}, true); !errors.Is(err, ErrInvalidPath) {
			t.Errorf("name %q: %v", name, err)
		}
	}
	for _, id := range []string{"..", "../..", "not-a-uuid", ""} {
		if err := s.PurgeTrash(context.Background(), "one", id); !errors.Is(err, ErrInvalidPath) {
			t.Errorf("purge %q: %v", id, err)
		}
	}
	wantItem(t, s, "a.txt", "a")
}

func TestTrashRestoreAndPurge(t *testing.T) {
	s := worldStore(t)
	ctx := context.Background()
	worldPut(t, s, "plugins/x/config.yml", []byte("old"))
	worldPut(t, s, "notes.txt", []byte("notes"))
	trashed, err := s.TrashFiles(ctx, "one", []string{"plugins/x", "missing", "notes.txt"})
	if err != nil || trashed[0].Err != nil || trashed[1].Err == nil || trashed[2].Err != nil {
		t.Fatal(trashed, err)
	}
	wantMissing(t, s, "plugins/x")
	wantMissing(t, s, "notes.txt")
	entries, err := s.ListTrash(ctx, "one")
	if err != nil || len(entries) != 2 || entries[0].Path != "notes.txt" || !entries[1].IsDir || entries[1].SizeBytes != 3 {
		t.Fatalf("trash: %+v %v", entries, err)
	}

	worldPut(t, s, "plugins/x/config.yml", []byte("new"))
	restore := func(policy ConflictPolicy, id string) FileOutcome {
		t.Helper()
		got, err := s.RestoreTrash(ctx, "one", []string{id}, policy)
		if err != nil {
			t.Fatal(err)
		}
		return got[0]
	}
	if got := restore(ConflictFail, trashed[0].TrashID); !errors.Is(got.Err, storage.ErrExists) || got.Path != "plugins/x" {
		t.Fatalf("restore over an existing folder: %+v", got)
	}
	if got := restore(ConflictKeepBoth, trashed[0].TrashID); got.Err != nil || got.Target != "plugins/x (2)" {
		t.Fatalf("keep both: %+v", got)
	}
	wantItem(t, s, "plugins/x/config.yml", "new")
	wantItem(t, s, "plugins/x (2)/config.yml", "old")
	if err = s.PurgeTrash(ctx, "one", trashed[2].TrashID); err != nil {
		t.Fatal(err)
	}
	if got := restore(ConflictFail, trashed[2].TrashID); !errors.Is(got.Err, os.ErrNotExist) {
		t.Fatalf("restored a purged item: %+v", got)
	}
	if n := trashCount(t, s); n != 0 {
		t.Fatalf("%d items left", n)
	}
}

func TestWorldDataNeedsStoppedServer(t *testing.T) {
	s := worldStore(t)
	ctx := context.Background()
	for _, rel := range []string{"world/level.dat", "world/playerdata/p.dat", "world/datapacks/a.txt", "notes.txt"} {
		worldPut(t, s, rel, []byte("x"))
	}
	worldPut(t, s, "archive/world/region/r.0.0.mca", []byte("x"))
	stopped, err := s.TrashFiles(ctx, "one", []string{"world/playerdata/p.dat"})
	if err != nil || stopped[0].Err != nil {
		t.Fatal(stopped, err)
	}
	if _, err = s.db.Exec(`UPDATE servers SET state='running' WHERE id='one'`); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"world", "world/level.dat", "world/datapacks/a.txt", "archive"} {
		if got := transfer(t, s, true, ConflictFail, "world/datapacks", rel)[0]; got.Err == nil {
			t.Errorf("moved %s while running", rel)
		}
		got, err := s.TrashFiles(ctx, "one", []string{rel})
		if err != nil || !errors.Is(got[0].Err, ErrWorldBusy) {
			t.Errorf("trashed %s while running: %+v %v", rel, got, err)
		}
	}
	got := transfer(t, s, false, ConflictFail, "world", "notes.txt")[0]
	if !errors.Is(got.Err, ErrWorldBusy) {
		t.Errorf("copied into a running world: %+v", got)
	}
	restored, err := s.RestoreTrash(ctx, "one", []string{stopped[0].TrashID}, ConflictFail)
	if err != nil || !errors.Is(restored[0].Err, ErrWorldBusy) {
		t.Fatalf("restored into a running world: %+v %v", restored, err)
	}
	if got, err := s.TrashFiles(ctx, "one", []string{"notes.txt"}); err != nil || got[0].Err != nil {
		t.Fatalf("ordinary files stay available: %+v %v", got, err)
	}
}

func TestDeletingServerRemovesHistoryAndTrash(t *testing.T) {
	s := worldStore(t)
	if _, err := s.WriteFileContent("one", "a.txt", "a"); err != nil {
		t.Fatal(err)
	}
	if got, err := s.TrashFiles(context.Background(), "one", []string{"a.txt"}); err != nil || got[0].Err != nil {
		t.Fatal(got, err)
	}
	s.removePanelFiles("one")
	for _, kind := range []string{fileHistoryDir, fileTrashDir} {
		if _, err := os.Stat(filepath.Join(s.dataDir, kind, "one")); !os.IsNotExist(err) {
			t.Errorf("%s remains: %v", kind, err)
		}
	}
}

// Every copy of the contested file must survive concurrent changes.
func TestConcurrentFileOperations(t *testing.T) {
	s := worldStore(t)
	ctx := context.Background()
	worldPut(t, s, "a.txt", []byte("start"))
	worldPut(t, s, "dest/keep.txt", []byte("x"))
	var wg sync.WaitGroup
	for _, operation := range []func(){
		func() { _, _ = s.WriteFileContent("one", "a.txt", "edit") },
		func() {
			_, _ = s.TransferFiles(ctx, "one", TransferInput{Paths: []string{"a.txt"}, Dest: "dest", OnConflict: ConflictKeepBoth}, true)
		},
		func() { _, _ = s.TrashFiles(ctx, "one", []string{"a.txt"}) },
		func() { _, _ = s.ListTrash(ctx, "one") },
		func() { _, _ = s.ListFileVersions(ctx, "one", "a.txt") },
		func() { _, _ = s.RenameExclusive("one", "a.txt", "b.txt") },
	} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 10 {
				operation()
			}
		}()
	}
	wg.Wait()
	entries, err := s.ListTrash(ctx, "one")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		got, err := s.RestoreTrash(ctx, "one", []string{entry.ID}, ConflictKeepBoth)
		if err != nil || got[0].Err != nil {
			t.Fatalf("restore: %+v %v", got, err)
		}
		if data, err := os.ReadFile(filepath.Join(s.dataPath("one"), got[0].Target)); err != nil || (string(data) != "start" && string(data) != "edit") {
			t.Fatalf("restored %q: %v", data, err)
		}
	}
}

func TestRenameUsesStoppedWorldGuard(t *testing.T) {
	s := worldStore(t)
	for _, rel := range []string{"world/level.dat", "world_nether/session.lock", "world_the_end/uid.dat", "world_the_end/notes.txt", "notes.txt"} {
		worldPut(t, s, rel, []byte("contents"))
	}
	if _, err := s.db.Exec("UPDATE servers SET state='running' WHERE id='one'"); err != nil {
		t.Fatal(err)
	}
	for _, rename := range []func(string, string, string) (FileEntry, error){s.Rename, s.RenameExclusive} {
		for _, rel := range []string{"world", "world/level.dat", "world_nether/session.lock", "world_the_end/notes.txt"} {
			if _, err := rename("one", rel, "renamed"); !errors.Is(err, ErrWorldBusy) {
				t.Errorf("rename %q while running: %v", rel, err)
			}
		}
	}
	if _, err := s.RenameExclusive("one", "notes.txt", "renamed.txt"); err != nil {
		t.Fatalf("ordinary rename while running: %v", err)
	}
	if _, err := s.db.Exec("UPDATE servers SET state='stopped' WHERE id='one'"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RenameExclusive("one", "world", "renamed-world"); err != nil {
		t.Fatalf("world rename while stopped: %v", err)
	}
	wantItem(t, s, "renamed-world/level.dat", "contents")
}
