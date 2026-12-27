package storage

import (
	"bufio"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

var errSizeUnreported = errors.New("filesystem size is not reported")

// DiskUsage describes a filesystem. Available space is what the panel's user
// can write, which may exclude blocks reserved for root.
type DiskUsage struct {
	Path           string `json:"path"`
	TotalBytes     uint64 `json:"total_bytes"`
	UsedBytes      uint64 `json:"used_bytes"`
	AvailableBytes uint64 `json:"available_bytes"`
}

// Drive is a mounted filesystem that keeps data across restarts. Path is its
// mount point.
type Drive struct {
	DiskUsage
	Device       string `json:"device"`
	FSType       string `json:"fs_type"`
	ReadOnly     bool   `json:"read_only"`
	Boot         bool   `json:"boot"`
	HoldsData    bool   `json:"holds_data"`
	HoldsBackups bool   `json:"holds_backups"`
	Error        string `json:"error,omitempty"`
}

const (
	mountTable = "/proc/self/mountinfo"
	// A network mount whose server is gone blocks every call on it.
	driveTimeout = 2 * time.Second
	driveStalled = "This drive is not responding. Check its connection."
)

// volatileFS lists filesystems that disappear with the container or a reboot.
var volatileFS = map[string]bool{"overlay": true, "tmpfs": true, "ramfs": true, "devtmpfs": true}

// hiddenFS lists virtual and read-only image filesystems that report a size but
// are not drives. Filesystems without a size are dropped when measured.
var hiddenFS = map[string]bool{
	"autofs": true, "efivarfs": true, "erofs": true, "hugetlbfs": true, "squashfs": true,
	"fuse.gvfsd-fuse": true, "fuse.lxcfs": true, "fuse.portal": true,
}

type mount struct {
	device   string // major:minor, shared by every mount of one filesystem
	root     string
	path     string
	fsType   string
	source   string
	readOnly bool
}

// Drives measures mounted filesystems. It remembers filesystems that stopped
// responding so repeated calls do not each leave a blocked thread behind.
type Drives struct {
	table   string
	timeout time.Duration
	measure func(string) (DiskUsage, error)
	mu      sync.Mutex
	pending map[string]bool
}

func NewDrives() *Drives {
	return &Drives{table: mountTable, timeout: driveTimeout, measure: DiskSpace, pending: map[string]bool{}}
}

// List returns every drive the panel can see, ordered by mount point. Inside a
// container that is limited to the drives mounted into it. Platforms without a
// Linux mount table report only the drive that holds dataDir. backupDir must
// already be resolved, because resolving a disconnected share can block.
func (d *Drives) List(dataDir, backupDir string) ([]Drive, error) {
	mounts, err := readMounts(d.table)
	if errors.Is(err, fs.ErrNotExist) {
		usage, err := d.measure(dataDir)
		if err != nil {
			return nil, err
		}
		return []Drive{{DiskUsage: usage, HoldsData: true, HoldsBackups: within(backupDir, ResolvePath(dataDir))}}, nil
	}
	if err != nil {
		return nil, err
	}

	// One filesystem can be mounted many times, for example by containers.
	byDevice := map[string][]mount{}
	for _, m := range mounts {
		if !hiddenFS[m.fsType] && !volatileFS[m.fsType] {
			byDevice[m.device] = append(byDevice[m.device], m)
		}
	}
	dataMount, _ := mountOf(mounts, ResolvePath(dataDir))
	backupMount, _ := mountOf(mounts, backupDir)

	var workers sync.WaitGroup
	var mu sync.Mutex
	drives := []Drive{}
	for device, candidates := range byDevice {
		// Prefer the whole filesystem over a bind-mounted folder of it.
		slices.SortFunc(candidates, func(a, b mount) int {
			if (a.root == "/") != (b.root == "/") {
				if a.root == "/" {
					return -1
				}
				return 1
			}
			if len(a.path) != len(b.path) {
				return len(a.path) - len(b.path)
			}
			return strings.Compare(a.path, b.path)
		})
		workers.Go(func() {
			drive, ok := d.probe(device, candidates)
			if !ok {
				return
			}
			drive.Boot = isBootMount(drive.Path)
			drive.HoldsData = device == dataMount.device
			drive.HoldsBackups = device == backupMount.device
			mu.Lock()
			drives = append(drives, drive)
			mu.Unlock()
		})
	}
	workers.Wait()
	slices.SortFunc(drives, func(a, b Drive) int { return strings.Compare(a.Path, b.Path) })
	return drives, nil
}

func (d *Drives) probe(device string, candidates []mount) (Drive, bool) {
	stalled := func() (Drive, bool) {
		m := candidates[0]
		return Drive{DiskUsage: DiskUsage{Path: m.path}, Device: m.source, FSType: m.fsType, ReadOnly: m.readOnly, Error: driveStalled}, true
	}
	d.mu.Lock()
	if d.pending[device] {
		d.mu.Unlock()
		return stalled()
	}
	d.pending[device] = true
	d.mu.Unlock()

	type result struct {
		drive Drive
		ok    bool
	}
	done := make(chan result, 1)
	go func() {
		var r result
		r.drive, r.ok = d.measureFirst(candidates)
		d.mu.Lock()
		delete(d.pending, device)
		d.mu.Unlock()
		done <- r
	}()
	timer := time.NewTimer(d.timeout)
	defer timer.Stop()
	select {
	case r := <-done:
		return r.drive, r.ok
	case <-timer.C:
		return stalled()
	}
}

// measureFirst skips single files such as the /etc/hosts mount of a container.
func (d *Drives) measureFirst(candidates []mount) (Drive, bool) {
	for _, m := range candidates {
		info, err := os.Stat(m.path)
		if err == nil && !info.IsDir() {
			continue
		}
		drive := Drive{DiskUsage: DiskUsage{Path: m.path}, Device: m.source, FSType: m.fsType, ReadOnly: m.readOnly}
		if err == nil {
			drive.DiskUsage, err = d.measure(m.path)
		}
		switch {
		case err == nil:
			return drive, true
		case errors.Is(err, errSizeUnreported):
			return Drive{}, false
		case errors.Is(err, fs.ErrPermission), errors.Is(err, fs.ErrNotExist):
			// Another mount of the same drive may be reachable.
			continue
		}
		drive.Path = m.path
		drive.Error = "Usage is unavailable: " + err.Error()
		return drive, true
	}
	return Drive{}, false
}

// isBootMount reports whether a mount point is a standard place for a boot or
// EFI system partition, such as /boot, /boot/efi, /boot/firmware, or /efi. A
// /boot folder on the root filesystem has no mount of its own.
func isBootMount(path string) bool {
	return within(path, "/boot") || within(path, "/efi")
}

// Filesystem describes the filesystem holding a folder. Volatile files
// disappear with the panel's container or a reboot.
type Filesystem struct {
	Type     string
	Volatile bool
	Boot     bool
}

// FilesystemOf returns the filesystem holding dir. Platforms without a Linux
// mount table report an empty one.
func FilesystemOf(dir string) (Filesystem, error) { return filesystemOf(mountTable, dir) }

func filesystemOf(table, dir string) (Filesystem, error) {
	mounts, err := readMounts(table)
	if errors.Is(err, fs.ErrNotExist) {
		return Filesystem{}, nil
	}
	if err != nil {
		return Filesystem{}, err
	}
	m, ok := mountOf(mounts, dir)
	return Filesystem{Type: m.fsType, Volatile: volatileFS[m.fsType], Boot: ok && isBootMount(m.path)}, nil
}

func mountOf(mounts []mount, path string) (mount, bool) {
	var best mount
	found := false
	for _, m := range mounts {
		// A later mount on the same path covers the earlier one.
		if within(path, m.path) && (!found || len(m.path) >= len(best.path)) {
			best, found = m, true
		}
	}
	return best, found
}

func within(path, dir string) bool {
	rel, err := filepath.Rel(dir, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// ResolvePath returns the absolute path of dir with symlinks resolved. Folders
// that do not exist yet are kept below their nearest existing parent.
func ResolvePath(dir string) string {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return dir
	}
	missing := ""
	for current := abs; ; current = filepath.Dir(current) {
		if resolved, err := filepath.EvalSymlinks(current); err == nil {
			return filepath.Join(resolved, missing)
		}
		if current == filepath.Dir(current) {
			return abs
		}
		missing = filepath.Join(filepath.Base(current), missing)
	}
}

func readMounts(table string) ([]mount, error) {
	f, err := os.Open(table)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return parseMounts(f)
}

// parseMounts reads the mountinfo format described in proc_pid_mountinfo(5).
func parseMounts(r io.Reader) ([]mount, error) {
	var mounts []mount
	scanner := bufio.NewScanner(r)
	scanner.Buffer(nil, 1<<20) // Overlay mounts list every layer on one line.
	for scanner.Scan() {
		before, after, ok := strings.Cut(scanner.Text(), " - ")
		fields, details := strings.Fields(before), strings.Fields(after)
		if !ok || len(fields) < 6 || len(details) < 2 {
			continue
		}
		m := mount{
			device: fields[2], root: unescapeMount(fields[3]), path: unescapeMount(fields[4]),
			fsType: details[0], source: unescapeMount(details[1]),
			readOnly: slices.Contains(strings.Split(fields[5], ","), "ro"),
		}
		if len(details) > 2 && slices.Contains(strings.Split(details[2], ","), "ro") {
			m.readOnly = true
		}
		// A later mount on the same path hides the earlier one.
		mounts = slices.DeleteFunc(mounts, func(old mount) bool { return old.path == m.path })
		mounts = append(mounts, m)
	}
	return mounts, scanner.Err()
}

// unescapeMount decodes the octal escapes used for spaces and other separators.
func unescapeMount(value string) string {
	var out strings.Builder
	for i := 0; i < len(value); i++ {
		if value[i] == '\\' && i+3 < len(value) {
			if code, err := strconv.ParseUint(value[i+1:i+4], 8, 8); err == nil {
				out.WriteByte(byte(code))
				i += 3
				continue
			}
		}
		out.WriteByte(value[i])
	}
	return out.String()
}
