package servers

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func readFixture(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile("testdata/modcrash/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

const failedLog = "[main/ERROR] [minecraft/Main]: Failed to start the minecraft server\n"

func TestDiagnoseModLogsClientCode(t *testing.T) {
	// Forge also lists the crashing mod as "failed to load"; it must not be
	// reported as a victim.
	log := failedLog + "\tCubes Without Borders (cwb) has failed to load correctly\n"
	d := diagnoseModLogs(log, readFixture(t, "client-code.txt"), nil, nil, nil)
	if len(d.FailedMods) != 0 {
		t.Fatalf("suspect also listed as victim: %v", d.FailedMods)
	}
	if !d.Failed || len(d.Suspects) != 1 {
		t.Fatalf("got %+v", d)
	}
	s := d.Suspects[0]
	if s.File != "cwb-5.0.0+1.20.0.forge.jar" || s.Kind != SuspectClientCode || s.ModID != "cwb" {
		t.Fatalf("suspect = %+v", s)
	}
}

func TestDiagnoseModLogsDependency(t *testing.T) {
	d := diagnoseModLogs(failedLog, readFixture(t, "dependency.txt"), nil, nil, nil)
	if len(d.Suspects) != 1 || d.Suspects[0].Kind != SuspectDependency || d.Suspects[0].File != "continuity-3.0.0+1.20.1.forge.jar" {
		t.Fatalf("got %+v", d)
	}
}

func TestDiagnoseModLogsCascadeBlamesNewMods(t *testing.T) {
	lastGood := []string{"irons_spellbooks", "block_factorys_bosses", "embeddium"}
	current := []string{"irons_spellbooks", "block_factorys_bosses", "loot_journal", "perception"}
	files := map[string]string{"loot_journal": "loot_journal-7.1.0.jar", "perception": "Perception-0.1.4.jar", "irons_spellbooks": "irons.jar"}
	d := diagnoseModLogs(failedLog, readFixture(t, "cascade.txt"), lastGood, current, files)
	if len(d.Suspects) != 2 || d.Suspects[0].File != "loot_journal-7.1.0.jar" || d.Suspects[1].File != "Perception-0.1.4.jar" {
		t.Fatalf("suspects = %+v", d.Suspects)
	}
	for _, s := range d.Suspects {
		if s.Kind != SuspectAddedRecently {
			t.Fatalf("kind = %s", s.Kind)
		}
	}
	want := map[string]bool{"irons_spellbooks": true, "block_factorys_bosses": true, "hostile_humans": true, "dacxirons": true}
	if len(d.FailedMods) != len(want) {
		t.Fatalf("failed mods = %v", d.FailedMods)
	}
	for _, id := range d.FailedMods {
		if !want[id] {
			t.Fatalf("unexpected victim %s", id)
		}
	}
}

func TestDiagnoseModLogsHealthyStart(t *testing.T) {
	d := diagnoseModLogs("Done (2.862s)! For help, type \"help\"\n", readFixture(t, "cascade.txt"), nil, nil, nil)
	if d.Failed || len(d.Suspects) != 0 {
		t.Fatalf("got %+v", d)
	}
}

func TestLoadedModIDs(t *testing.T) {
	log := "[Puzzles Lib/]: Loading 2 mods:\n\t- advancementplaques 1.6.9\n\t- alexscaves 2.0.2\n\t\t|-- nested 1.0\n"
	ids := loadedModIDs(log)
	if len(ids) != 2 || ids[0] != "advancementplaques" || ids[1] != "alexscaves" {
		t.Fatalf("ids = %v", ids)
	}
}

func modJar(t *testing.T, modID string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("META-INF/mods.toml")
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(w, "modLoader=\"javafml\"\n[[mods]]\nmodId=\"%s\"\nversion=\"1.0\"\n", modID)
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestDiagnoseModCrashReadsServerFiles(t *testing.T) {
	s := newTestStore(t, "id", "stopped")
	if _, err := s.db.Exec(`UPDATE servers SET server_type='forge' WHERE id='id'`); err != nil {
		t.Fatal(err)
	}
	good := "[Puzzles Lib/]: Loading 1 mods:\n\t- quark 4.0\nDone (2.1s)! For help\n"
	failed := "[Puzzles Lib/]: Loading 2 mods:\n\t- quark 4.0\n\t- loot_journal 7.1\n" +
		"Attempted to load class com/mojang/blaze3d/vertex/PoseStack for invalid dist DEDICATED_SERVER\n" + failedLog
	writeLogFixture(t, s, "logs/2026-12-12-1.log.gz", gzipLog(t, []byte(good)))
	writeLogFixture(t, s, "logs/2026-12-12-2.log.gz", gzipLog(t, []byte(failed)))
	latest := writeLogFixture(t, s, "logs/latest.log", []byte(failed))
	old := time.Now().Add(-time.Hour)
	os.Chtimes(filepath.Join(filepath.Dir(latest), "2026-12-12-1.log.gz"), old, old)
	// An old crash report from an earlier failure must be ignored.
	report := writeLogFixture(t, s, "crash-reports/crash-old-fml.txt", []byte(readFixture(t, "client-code.txt")))
	os.Chtimes(report, old, old)
	writeLogFixture(t, s, "mods/loot_journal-7.1.jar", modJar(t, "loot_journal"))
	writeLogFixture(t, s, "mods/quark-4.0.jar", modJar(t, "quark"))

	d, err := s.DiagnoseModCrash(context.Background(), "id")
	if err != nil {
		t.Fatal(err)
	}
	if !d.Failed || len(d.Suspects) != 1 || d.Suspects[0].File != "loot_journal-7.1.jar" || d.Suspects[0].Kind != SuspectAddedRecently {
		t.Fatalf("got %+v", d)
	}
}
