package backups

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/mcm-panel/mcm/internal/storage"
)

// DestinationKey stores the backup directory chosen in the panel. An absent or
// empty value uses the configured MCM_BACKUP_DIR.
const DestinationKey = "backup_destination"

// destinationMarker proves the chosen drive is mounted. Without it, a missing
// drive would silently send archives to the disk underneath the mount point.
const destinationMarker = ".mcm-backup-destination"

const destinationTimeout = 5 * time.Second

var (
	ErrInvalidDestination     = errors.New("invalid backup destination")
	ErrDestinationUnavailable = errors.New("backup destination is unavailable")
	errDestinationStalled     = errors.New("the drive is not responding")
)

// Destination describes where new local archives are written.
type Destination struct {
	Path        string `json:"path"`
	DefaultPath string `json:"default_path"`
	Custom      bool   `json:"custom"`
	Error       string `json:"error,omitempty"`
}

// customDestination returns the directory chosen in the panel, or "" when local
// archives use the configured backup directory.
func (s *Store) customDestination(ctx context.Context) (string, error) {
	var dir string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM settings WHERE key=?`, DestinationKey).Scan(&dir)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("read backup destination: %w", err)
	}
	return dir, nil
}

// Destination reports the current destination and whether it can be used.
func (s *Store) Destination(ctx context.Context) (Destination, error) {
	dir, err := s.customDestination(ctx)
	if err != nil {
		return Destination{}, err
	}
	d := Destination{Path: storage.ResolvePath(s.backupDir), DefaultPath: storage.ResolvePath(s.backupDir)}
	if dir != "" {
		d.Path, d.Custom = dir, true
		if err := s.checkDestination(dir); err != nil {
			d.Error = err.Error()
		}
	}
	return d, nil
}

// SetDestination changes where new local archives are written. Existing archives
// stay where they are, and each record remembers its directory. An empty path
// returns to the configured backup directory.
func (s *Store) SetDestination(ctx context.Context, path string) error {
	path = strings.TrimSpace(path)
	if path != "" {
		path = filepath.Clean(path)
		if !filepath.IsAbs(path) || strings.ContainsRune(path, 0) {
			return fmt.Errorf("%w: enter an absolute folder path, such as /mnt/backups/mcm", ErrInvalidDestination)
		}
		if storage.ResolvePath(path) == storage.ResolvePath(s.backupDir) {
			path = ""
		}
	}
	if path != "" {
		var err error
		if path, err = s.prepareDestination(path); err != nil {
			return err
		}
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, DestinationKey, path)
	if err != nil {
		return fmt.Errorf("save backup destination: %w", err)
	}
	return nil
}

// prepareDestination creates at most the last folder, so a mistyped or
// unmounted drive is reported instead of being created on the system disk.
func (s *Store) prepareDestination(path string) (string, error) {
	// Checked before access, so nobody is told how to open up a boot partition.
	if err := s.checkDrive(path); err != nil {
		return "", err
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(path))
	if errors.Is(err, fs.ErrNotExist) {
		return "", fmt.Errorf("%w: %s does not exist. Mount the drive first, or create that folder", ErrInvalidDestination, filepath.Dir(path))
	}
	if err != nil {
		return "", s.destinationAccessError(filepath.Dir(path), err)
	}
	dir := filepath.Join(parent, filepath.Base(path))
	if resolved, err := filepath.EvalSymlinks(dir); err == nil {
		dir = resolved
	} else if !errors.Is(err, fs.ErrNotExist) {
		return "", s.destinationAccessError(dir, err)
	} else if _, err := os.Lstat(dir); err == nil {
		return "", fmt.Errorf("%w: %s is a link to a folder that does not exist", ErrInvalidDestination, dir)
	}
	// Links may have led to another drive.
	if err := s.checkDrive(dir); err != nil {
		return "", err
	}
	// Checking the parent as well keeps a rejected folder from being created.
	servers := filepath.Join(s.dataDir, "servers")
	for _, candidate := range []string{parent, dir} {
		if err := validateArchiveDestination(servers, candidate); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return "", fmt.Errorf("%w: %v", ErrInvalidDestination, err)
		}
	}
	if err := os.Mkdir(dir, 0o755); err != nil && !errors.Is(err, fs.ErrExist) {
		return "", s.destinationAccessError(dir, err)
	}
	if info, err := os.Stat(dir); err != nil {
		return "", s.destinationAccessError(dir, err)
	} else if !info.IsDir() {
		return "", fmt.Errorf("%w: %s is not a folder", ErrInvalidDestination, dir)
	}
	// Writing the marker also proves the panel can write here.
	marker := "MCM stores server backups in this folder. Keep this file: it shows that the backup drive is mounted.\n"
	if err := os.WriteFile(filepath.Join(dir, destinationMarker), []byte(marker), 0o644); err != nil {
		return "", s.destinationAccessError(dir, err)
	}
	return dir, nil
}

// checkDrive rejects filesystems that must not hold backups.
func (s *Store) checkDrive(dir string) error {
	filesystem, err := s.filesystem(dir)
	switch {
	case err != nil:
		return fmt.Errorf("check backup drive: %w", err)
	case filesystem.Boot:
		return fmt.Errorf("%w: %s is on the server's boot partition. Filling it can stop the server from starting or updating. Choose a folder on another drive", ErrInvalidDestination, dir)
	case filesystem.Volatile:
		return fmt.Errorf("%w: %s is on temporary storage that is erased with the container or at restart. Choose a folder on a mounted drive; if the panel runs in a container, mount the drive into it first", ErrInvalidDestination, dir)
	}
	return nil
}

// checkDestination confirms that the drive holding dir is mounted. The deadline
// keeps an unreachable network share from blocking the caller.
func (s *Store) checkDestination(dir string) error {
	done := make(chan error, 1)
	go func() {
		_, err := os.Stat(filepath.Join(dir, destinationMarker))
		done <- err
	}()
	timer := time.NewTimer(destinationTimeout)
	defer timer.Stop()
	select {
	case err := <-done:
		if errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("%w: the drive for %s is not mounted. Reconnect it, or save the destination again in App Settings → Storage", ErrDestinationUnavailable, dir)
		}
		if err != nil {
			return fmt.Errorf("%w: %w", ErrDestinationUnavailable, err)
		}
		return nil
	case <-timer.C:
		return fmt.Errorf("%w: %s: %w", ErrDestinationUnavailable, dir, errDestinationStalled)
	}
}

// writeDirs returns the chosen destination, if any, and the directory for new
// archives and their staging files. S3 staging stays in the configured
// directory, so a disconnected local destination does not stop cloud backups.
func (s *Store) writeDirs(ctx context.Context, target string) (custom, dir string, err error) {
	if target != "local" {
		return "", s.backupDir, nil
	}
	if custom, err = s.customDestination(ctx); err != nil || custom != "" {
		return custom, custom, err
	}
	return "", s.backupDir, nil
}

// Drives lists the mounted drives and marks those holding server data and new
// local backups.
func (s *Store) Drives(ctx context.Context) ([]storage.Drive, error) {
	dir, err := s.customDestination(ctx)
	if err != nil {
		return nil, err
	}
	if dir == "" {
		dir = storage.ResolvePath(s.backupDir)
	}
	return s.drives.List(s.dataDir, dir)
}

// archivePath returns the file for a local backup inside dir.
func archivePath(dir, serverID, backupID string) string {
	return filepath.Join(dir, serverID, backupID+".tar.gz")
}

// existingLocalBackupPath finds a local archive. It looks in the directory that
// received it, then in the current destination and earlier defaults, so archives
// moved to another drive by hand are still found.
func (s *Store) existingLocalBackupPath(ctx context.Context, b Backup) (string, error) {
	var unavailable error
	var dirs []string
	if b.StorageDir != "" {
		unavailable = s.checkDestination(b.StorageDir)
		if errors.Is(unavailable, errDestinationStalled) {
			return "", unavailable
		}
		dirs = append(dirs, b.StorageDir)
	}
	dirs = append(dirs, s.backupDir, filepath.Join(s.dataDir, "backups"))
	if custom, err := s.customDestination(ctx); err != nil {
		return "", err
	} else if custom != "" && custom != b.StorageDir && s.checkDestination(custom) == nil {
		dirs = append(dirs, custom)
	}
	for _, dir := range dirs {
		path := archivePath(dir, b.ServerID, b.ID)
		if _, err := os.Stat(path); err == nil || !errors.Is(err, fs.ErrNotExist) {
			return path, err
		}
	}
	// A missing drive must not look like a missing archive: deleting the record
	// would orphan the file on the disconnected drive.
	if unavailable != nil {
		return "", unavailable
	}
	path := archivePath(dirs[0], b.ServerID, b.ID)
	return path, &fs.PathError{Op: "stat", Path: path, Err: fs.ErrNotExist}
}
