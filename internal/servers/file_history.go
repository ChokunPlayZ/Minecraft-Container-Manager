package servers

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"time"
	"unicode/utf8"

	"github.com/mcm-panel/mcm/internal/storage"
)

// File history and trash live beside the servers directory, never inside a
// server's own folder, which is mounted into its container.
const (
	fileHistoryDir = "file-history"
	fileTrashDir   = "file-trash"

	maxFileVersions           = 50
	maxFileVersionBytes int64 = 50 << 20
)

// ErrNotText is returned instead of handing the editor bytes it would corrupt.
var ErrNotText = errors.New("file is not UTF-8 text")

// FileVersion is one saved state of a text file.
type FileVersion struct {
	ID        int64     `json:"id"`
	Revision  string    `json:"revision"`
	SizeBytes int64     `json:"size_bytes"`
	SavedAt   time.Time `json:"saved_at"`
	Current   bool      `json:"current"`
}

func isText(data []byte) bool { return utf8.Valid(data) && bytes.IndexByte(data, 0) < 0 }

// openPanelDir opens a server's folder in panel-only storage.
func (s *Store) openPanelDir(kind, id string) (*os.Root, error) {
	if !storage.ValidID(id) {
		return nil, ErrInvalidPath
	}
	dir := filepath.Join(s.dataDir, kind, id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	return os.OpenRoot(dir)
}

// recordFileVersion keeps data as the newest version of a file, unless it
// already is. Contents are stored once per revision.
func (s *Store) recordFileVersion(ctx context.Context, id, rel string, data []byte, savedAt time.Time) error {
	revision := fileRevision(string(data))
	var newest string
	err := s.db.QueryRowContext(ctx, `SELECT revision FROM file_versions WHERE server_id=? AND path=? ORDER BY id DESC LIMIT 1`, id, rel).Scan(&newest)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if newest == revision {
		return nil
	}
	root, err := s.openPanelDir(fileHistoryDir, id)
	if err != nil {
		return err
	}
	defer root.Close()
	if _, err = root.Lstat(revision); os.IsNotExist(err) {
		_, err = storage.Write(ctx, root, revision, bytes.NewReader(data), maxEditBytes, 0600)
	}
	if err != nil {
		return err
	}
	if _, err = s.db.ExecContext(ctx, `INSERT INTO file_versions(server_id,path,revision,size_bytes,saved_at) VALUES(?,?,?,?,?)`,
		id, rel, revision, len(data), savedAt.UTC().Format(time.RFC3339Nano)); err != nil {
		return err
	}
	if err = s.pruneFileVersions(ctx, root, id, rel); err != nil {
		log.Printf("[servers] prune file history server=%s: %v", id, err)
	}
	return nil
}

// pruneFileVersions drops the oldest versions beyond the count and size limits.
// The two newest always stay, so the latest save can be undone.
func (s *Store) pruneFileVersions(ctx context.Context, root *os.Root, id, rel string) error {
	rows, err := s.db.QueryContext(ctx, `SELECT id,revision,size_bytes FROM file_versions WHERE server_id=? AND path=? ORDER BY id DESC`, id, rel)
	if err != nil {
		return err
	}
	type version struct {
		id       int64
		revision string
	}
	var expired []version
	var total int64
	for count := 1; rows.Next(); count++ {
		var v version
		var size int64
		if err = rows.Scan(&v.id, &v.revision, &size); err != nil {
			rows.Close()
			return err
		}
		total += size
		if count > 2 && (count > maxFileVersions || total > maxFileVersionBytes) {
			expired = append(expired, v)
		}
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	for _, v := range expired {
		if _, err = s.db.ExecContext(ctx, `DELETE FROM file_versions WHERE id=?`, v.id); err != nil {
			return err
		}
		var used int
		if err = s.db.QueryRowContext(ctx, `SELECT COUNT(1) FROM file_versions WHERE server_id=? AND revision=?`, id, v.revision).Scan(&used); err != nil {
			return err
		}
		if used == 0 {
			if err = root.Remove(v.revision); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	return nil
}

// moveFileHistory follows a renamed file or folder. The move has already
// happened, so a failure is logged rather than reported as a failed move.
func (s *Store) moveFileHistory(ctx context.Context, id, from, to string) {
	_, err := s.db.ExecContext(context.WithoutCancel(ctx),
		`UPDATE file_versions SET path = ? || substr(path, length(?)+1) WHERE server_id=? AND (path=? OR substr(path, 1, length(?)+1) = ? || '/')`,
		to, from, id, from, from, from)
	if err != nil {
		log.Printf("[servers] move file history server=%s: %v", id, err)
	}
}

// ListFileVersions returns a file's saved versions, newest first.
func (s *Store) ListFileVersions(ctx context.Context, id, rel string) ([]FileVersion, error) {
	rel, err := safeRel(rel)
	if err != nil || rel == "." {
		return nil, ErrInvalidPath
	}
	unlock := s.lockWorld(id, false)
	defer unlock()
	root, err := s.openDataRoot(id)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	s.fileEditMu.Lock()
	defer s.fileEditMu.Unlock()
	current := ""
	if data, _, err := readEditableFile(root, rel); err == nil {
		current = fileRevision(string(data))
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id,revision,size_bytes,saved_at FROM file_versions WHERE server_id=? AND path=? ORDER BY id DESC`, id, rel)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	versions := []FileVersion{}
	for rows.Next() {
		var v FileVersion
		var savedAt string
		if err = rows.Scan(&v.ID, &v.Revision, &v.SizeBytes, &savedAt); err != nil {
			return nil, err
		}
		v.SavedAt, _ = time.Parse(time.RFC3339Nano, savedAt)
		v.Current = v.Revision == current
		versions = append(versions, v)
	}
	return versions, rows.Err()
}

// ReadFileVersion returns the text of one saved version.
func (s *Store) ReadFileVersion(ctx context.Context, id, rel string, versionID int64) (FileContent, error) {
	rel, err := safeRel(rel)
	if err != nil || rel == "." {
		return FileContent{}, ErrInvalidPath
	}
	unlock := s.lockWorld(id, false)
	defer unlock()
	if _, err = s.Get(ctx, id); err != nil {
		return FileContent{}, err
	}
	s.fileEditMu.Lock()
	defer s.fileEditMu.Unlock()
	var revision string
	err = s.db.QueryRowContext(ctx, `SELECT revision FROM file_versions WHERE id=? AND server_id=? AND path=?`, versionID, id, rel).Scan(&revision)
	if errors.Is(err, sql.ErrNoRows) {
		return FileContent{}, ErrPathNotFound
	}
	if err != nil {
		return FileContent{}, err
	}
	root, err := s.openPanelDir(fileHistoryDir, id)
	if err != nil {
		return FileContent{}, err
	}
	defer root.Close()
	data, _, err := readEditableFile(root, revision)
	if err != nil {
		return FileContent{}, err
	}
	if fileRevision(string(data)) != revision {
		return FileContent{}, fmt.Errorf("stored version %d is damaged", versionID)
	}
	if !isText(data) {
		return FileContent{}, ErrNotText
	}
	return textContent(rel, data), nil
}

// readEditableFile reads a regular file up to the editor's size limit.
func readEditableFile(root *os.Root, rel string) ([]byte, os.FileInfo, error) {
	f, err := storage.OpenRegular(root, rel)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	data, err := io.ReadAll(io.LimitReader(f, maxEditBytes+1))
	if err != nil {
		return nil, nil, err
	}
	if int64(len(data)) > maxEditBytes {
		return nil, nil, ErrReadTooLarge
	}
	return data, info, nil
}

// removePanelFiles discards a deleted server's history and trash. Nothing can
// reach them once the server record is gone.
func (s *Store) removePanelFiles(id string) {
	for _, kind := range []string{fileHistoryDir, fileTrashDir} {
		if err := os.RemoveAll(filepath.Join(s.dataDir, kind, id)); err != nil {
			log.Printf("[servers] remove %s server=%s: %v", kind, id, err)
		}
	}
}
