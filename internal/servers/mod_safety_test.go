//go:build unix

package servers

import (
	"context"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// writerFunc lets a test act at the moment the code under test logs.
type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }

const clientOnlyFabric = `{"id":"sodium","environment":"client"}`

func TestSanitizeClientModsDoesNotFollowSwappedJars(t *testing.T) {
	outside := createTestJar(t, t.TempDir(), "outside.jar", map[string]string{"fabric.mod.json": clientOnlyFabric})
	cases := map[string]func(t *testing.T, path string){
		"link": func(t *testing.T, path string) {
			if err := os.Symlink(outside, path); err != nil {
				t.Error(err)
			}
		},
		"FIFO": makeFIFO,
	}
	for name, swap := range cases {
		t.Run(name, func(t *testing.T) {
			s, id := newCopySource(t)
			mods := filepath.Join(s.dataPath(id), "mods")
			if err := os.Mkdir(mods, 0o755); err != nil {
				t.Fatal(err)
			}
			// a.jar cannot be disabled, so it is logged after the directory
			// was listed and before b.jar is opened.
			createTestJar(t, mods, "a.jar", map[string]string{"fabric.mod.json": clientOnlyFabric})
			createTestJar(t, mods, "a.jar.disabled", nil)
			target := createTestJar(t, mods, "b.jar", nil)

			previous := log.Writer()
			t.Cleanup(func() { log.SetOutput(previous) })
			swapped := false
			log.SetOutput(writerFunc(func(p []byte) (int, error) {
				if !swapped && strings.Contains(string(p), "a.jar") {
					swapped = true
					if err := os.Remove(target); err != nil {
						t.Error(err)
					}
					swap(t, target)
				}
				return len(p), nil
			}))

			var quarantined []string
			var err error
			finishes(t, "SanitizeClientMods", func() { quarantined, err = s.SanitizeClientMods(context.Background(), id) })
			if !swapped || err != nil || len(quarantined) != 0 {
				t.Fatalf("swapped = %v, quarantined = %v, err = %v", swapped, quarantined, err)
			}
		})
	}
}

func TestModReadsDoNotFollowALinkedModsDirectory(t *testing.T) {
	outside := t.TempDir()
	createTestJar(t, outside, "secret.jar", nil)
	if err := os.WriteFile(filepath.Join(outside, ".mcm_mods_meta.json"), []byte(`{"secret.jar":{"provider":"private"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "mods")
	if err := os.Symlink(outside, dir); err != nil {
		t.Fatal(err)
	}
	if meta, ok := getModMeta(dir, "secret.jar"); ok {
		t.Errorf("read metadata through the link: %+v", meta)
	}
	if name, ok := resolveModDirEntry(dir, "secret"); ok {
		t.Errorf("listed %q through the link", name)
	}
}

func TestListModsReadsJarMetadata(t *testing.T) {
	s, id := newCopySource(t)
	plugins := filepath.Join(s.dataPath(id), "plugins")
	if err := os.Mkdir(plugins, 0o755); err != nil {
		t.Fatal(err)
	}
	jar := createTestJar(t, plugins, "demo.jar", map[string]string{"plugin.yml": "name: Demo\nversion: 1.2\n"})
	makeFIFO(t, filepath.Join(plugins, "pipe.jar"))
	if err := os.Symlink(jar, filepath.Join(plugins, "link.jar")); err != nil {
		t.Fatal(err)
	}

	var list ModListResult
	var err error
	finishes(t, "ListMods", func() { list, err = s.ListMods(context.Background(), id) })
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Items) != 1 || list.Items[0].ModID != "Demo" || list.Items[0].Version != "1.2" || list.Items[0].SHA1 == "" {
		t.Fatalf("items = %+v", list.Items)
	}
}
