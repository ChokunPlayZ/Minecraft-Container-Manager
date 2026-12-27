package storage

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func testDrives(t *testing.T, table string, measure func(string) (DiskUsage, error)) *Drives {
	t.Helper()
	path := filepath.Join(t.TempDir(), "mountinfo")
	if err := os.WriteFile(path, []byte(table), 0o644); err != nil {
		t.Fatal(err)
	}
	return &Drives{table: path, timeout: 50 * time.Millisecond, measure: measure, pending: map[string]bool{}}
}

func TestDrivesListsPhysicalAndNetworkDrivesOnce(t *testing.T) {
	root := ResolvePath(t.TempDir())
	for _, dir := range []string{"data", "bind-mount", "usb drive", "nas", "run"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "hosts"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	table := strings.ReplaceAll(`1 0 0:30 / / rw - overlay overlay rw,lowerdir=/a:/b
2 1 8:1 /etc/hosts ROOT/hosts rw - ext4 /dev/sda1 rw
3 1 8:1 /srv/mcm ROOT/data rw,relatime shared:1 master:2 - ext4 /dev/sda1 rw
4 1 8:1 /srv/other ROOT/bind-mount rw - ext4 /dev/sda1 rw
5 1 8:17 / ROOT/usb\040drive ro,noatime - ext4 /dev/sdb1 rw
6 1 0:50 / ROOT/nas rw - nfs4 nas:/backups rw
7 1 0:23 / ROOT/run rw - tmpfs tmpfs rw
8 1 0:24 / ROOT/proc rw - proc proc rw
malformed line
`, "ROOT", root)
	drives, err := testDrives(t, table, func(path string) (DiskUsage, error) {
		return DiskUsage{Path: path, TotalBytes: 100, UsedBytes: 40, AvailableBytes: 50}, nil
	}).List(filepath.Join(root, "data"), filepath.Join(root, "nas", "mcm"))
	if err != nil {
		t.Fatal(err)
	}
	if len(drives) != 3 {
		t.Fatalf("expected data, NAS, and USB drives: %+v", drives)
	}
	data, nas, usb := drives[0], drives[1], drives[2]
	if data.Path != filepath.Join(root, "data") || !data.HoldsData || data.HoldsBackups || data.ReadOnly || data.TotalBytes != 100 {
		t.Fatalf("data drive = %+v", data)
	}
	if nas.Path != filepath.Join(root, "nas") || nas.HoldsData || !nas.HoldsBackups || nas.FSType != "nfs4" || nas.Device != "nas:/backups" {
		t.Fatalf("NAS = %+v", nas)
	}
	if usb.Path != filepath.Join(root, "usb drive") || !usb.ReadOnly || usb.HoldsBackups {
		t.Fatalf("USB drive = %+v", usb)
	}
}

func TestDrivesReportsStalledAndBrokenDrivesWithoutHidingOthers(t *testing.T) {
	root := ResolvePath(t.TempDir())
	for _, dir := range []string{"data", "hung", "stale", "virtual"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	release := make(chan struct{})
	calls := make(chan string, 10)
	table := strings.ReplaceAll("1 0 8:1 / ROOT/data rw - ext4 /dev/sda1 rw\n2 0 0:40 / ROOT/hung rw - nfs nas:/a rw\n3 0 0:41 / ROOT/stale rw - nfs nas:/b rw\n4 0 0:42 / ROOT/virtual rw - newfs none rw\n", "ROOT", root)
	d := testDrives(t, table, func(path string) (DiskUsage, error) {
		switch filepath.Base(path) {
		case "hung":
			calls <- path
			<-release
		case "stale":
			return DiskUsage{}, syscall.EIO
		case "virtual":
			return DiskUsage{}, errSizeUnreported
		}
		return DiskUsage{Path: path, TotalBytes: 100}, nil
	})
	for range 3 {
		drives, err := d.List(filepath.Join(root, "data"), "")
		if err != nil || len(drives) != 3 {
			t.Fatalf("drives = %+v, %v", drives, err)
		}
		if drives[0].TotalBytes != 100 || drives[1].Error != driveStalled || drives[2].Error == "" || drives[2].Path != filepath.Join(root, "stale") {
			t.Fatalf("drives = %+v", drives)
		}
	}
	if len(calls) != 1 {
		t.Fatalf("stalled drive was measured %d times", len(calls))
	}
	close(release)
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		drives, err := d.List(filepath.Join(root, "data"), "")
		if err == nil && len(drives) == 3 && drives[1].Error == "" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("drive did not recover: %+v, %v", drives, err)
		}
	}
}

func TestDrivesWithoutMountTableReportsDataDrive(t *testing.T) {
	d := NewDrives()
	d.table = filepath.Join(t.TempDir(), "missing")
	dir := t.TempDir()
	drives, err := d.List(dir, filepath.Join(ResolvePath(dir), "backups"))
	if err != nil || len(drives) != 1 || !drives[0].HoldsData || !drives[0].HoldsBackups || drives[0].TotalBytes == 0 {
		t.Fatalf("drives = %+v, %v", drives, err)
	}
}

func TestMountOfUsesDeepestVisibleMount(t *testing.T) {
	mounts, err := parseMounts(strings.NewReader(`1 0 0:30 / / rw - overlay overlay rw
2 1 0:31 / /mnt/disk rw - autofs systemd-1 rw
3 1 8:17 / /mnt/disk rw - ext4 /dev/sdb1 rw
`))
	if err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]string{"/mnt/disk": "ext4", "/mnt/disk/mcm": "ext4", "/mnt/disk2": "overlay", "/data": "overlay"} {
		if m, ok := mountOf(mounts, path); !ok || m.fsType != want {
			t.Fatalf("%s = %+v, want %s", path, m, want)
		}
	}
}

func TestBootPartitionsAreRecognized(t *testing.T) {
	d := testDrives(t, `1 0 8:2 / / rw - ext4 /dev/sda2 rw
2 1 8:1 / /boot rw - ext4 /dev/sda1 rw
3 2 8:3 / /boot/efi rw - vfat /dev/sda3 rw
4 1 8:17 / /mnt/boot rw - ext4 /dev/sdb1 rw
5 1 8:33 / /bootleg rw - ext4 /dev/sdc1 rw
`, func(path string) (DiskUsage, error) { return DiskUsage{Path: path, TotalBytes: 1}, nil })
	for path, want := range map[string]bool{
		"/": false, "/data": false, "/boot": true, "/boot/mcm": true, "/boot/efi/mcm": true, "/mnt/boot/mcm": false, "/bootleg/mcm": false,
	} {
		if got, err := filesystemOf(d.table, path); err != nil || got.Boot != want {
			t.Errorf("%s = %+v, %v; want boot %v", path, got, err, want)
		}
	}
	for path, want := range map[string]bool{"/efi": true, "/boot/firmware": true, "/": false} {
		if isBootMount(path) != want {
			t.Errorf("isBootMount(%s) != %v", path, want)
		}
	}
	// Without its own partition, /boot is an ordinary folder of the root drive.
	d = testDrives(t, "1 0 8:2 / / rw - ext4 /dev/sda2 rw\n", nil)
	if got, err := filesystemOf(d.table, "/boot/mcm"); err != nil || got.Boot {
		t.Errorf("folder on root = %+v, %v", got, err)
	}
}
