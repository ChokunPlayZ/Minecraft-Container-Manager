package backups

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/mcm-panel/mcm/internal/storage"
)

func TestAccessAdvice(t *testing.T) {
	host := panelAccount{uid: 1000, name: "mcm (UID 1000)", asRoot: "sudo"}
	compose := panelAccount{uid: 1000, name: "UID 1000", asRoot: "docker exec -u 0 mcm"}
	base := t.TempDir()
	missing := filepath.Join(base, "new")
	empty, used, marked, linked := filepath.Join(base, "empty"), filepath.Join(base, "used"), filepath.Join(base, "marked"), filepath.Join(base, "linked")
	for _, dir := range []string{empty, used, marked, linked} {
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, file := range []string{filepath.Join(used, "hosts"), filepath.Join(marked, destinationMarker)} {
		if err := os.WriteFile(file, nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(used, "hosts"), filepath.Join(linked, destinationMarker)); err != nil {
		t.Fatal(err)
	}
	for name, tc := range map[string]struct {
		account              panelAccount
		dir, blocked, fsType string
		message, command     string
	}{
		"new folder":       {host, missing, "", "ext4", "runs as mcm (UID 1000)", "sudo mkdir " + missing + " && sudo chown 1000 " + missing},
		"compose":          {compose, missing, "", "ext4", "", "docker exec -u 0 mcm mkdir " + missing + " && docker exec -u 0 mcm chown 1000 " + missing},
		"empty folder":     {host, empty, "", "", "", "sudo chown 1000 " + empty + " && sudo chmod u+rwx " + empty},
		"earlier backups":  {host, marked, "", "ext4", "", "sudo chown 1000 " + marked + " " + filepath.Join(marked, destinationMarker) + " && sudo chmod u+rwx " + marked},
		"folder in use":    {host, used, "", "ext4", filepath.Join(used, "mcm-backups"), ""},
		"linked marker":    {host, linked, "", "ext4", filepath.Join(linked, "mcm-backups"), ""},
		"blocked parent":   {host, "/media/al/usb", "/media/al", "ext4", "", "sudo chmod a+x /media/al"},
		"exfat":            {host, missing, "", "exfat", "uid=1000", ""},
		"nfs":              {host, missing, "", "nfs4", "UID 1000", ""},
		"root":             {panelAccount{uid: 0, name: "root (UID 0)", asRoot: "sudo"}, missing, "", "ext4", "root", ""},
		"control in path":  {host, base + "/a\nb", "", "ext4", "", ""},
		"shell characters": {host, base + "/$(id) o'x", "", "ext4", "", "sudo mkdir '" + base + `/$(id) o'\''x' && sudo chown 1000 '` + base + `/$(id) o'\''x'`},
	} {
		got := accessAdvice(tc.account, tc.dir, tc.blocked, tc.fsType)
		if got.Command != tc.command || !strings.Contains(got.Message, tc.message) {
			t.Errorf("%s: message %q, command %q; want %q", name, got.Message, got.Command, tc.command)
		}
	}
}

func TestShellQuoteSurvivesShell(t *testing.T) {
	for _, value := range []string{"/mnt/usb", "/mnt/My Drive", "/a'b", "/$(id)`id`;&|\"\\", "/ไทย"} {
		out, err := exec.Command("sh", "-c", "printf %s "+shellQuote(value)).Output()
		if err != nil || string(out) != value {
			t.Errorf("%q became %q: %v", value, out, err)
		}
	}
}

func TestSetDestinationExplainsMissingAccess(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root ignores folder permissions")
	}
	s := openDestinationStore(t)
	writeTestWorld(t, s, "server", "world")
	base := storage.ResolvePath(t.TempDir())
	locked := filepath.Join(base, "locked")
	dir := filepath.Join(locked, "mcm")
	if err := os.Mkdir(locked, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o755) })
	for mode, want := range map[os.FileMode]string{0o555: "mkdir " + shellQuote(dir), 0o600: "chmod a+x " + shellQuote(locked)} {
		if err := os.Chmod(locked, mode); err != nil {
			t.Fatal(err)
		}
		err := s.SetDestination(context.Background(), dir)
		var access *AccessError
		if !errors.Is(err, ErrInvalidDestination) || !errors.As(err, &access) {
			t.Fatalf("mode %o: %v", mode, err)
		}
		if !strings.Contains(access.Command, want) || !strings.Contains(err.Error(), "UID "+strconv.Itoa(os.Getuid())) {
			t.Errorf("mode %o: %v, command %q, want %q", mode, err, access.Command, want)
		}
	}
}
