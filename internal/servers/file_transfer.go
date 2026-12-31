package servers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/mcm-panel/mcm/internal/storage"
)

// ErrBatchSize is returned when a request names no items or too many.
var ErrBatchSize = errors.New("choose between 1 and 1,000 items")

const maxFileBatch = 1000

// ConflictPolicy decides what happens when a destination is already taken.
type ConflictPolicy string

const (
	ConflictFail     ConflictPolicy = "fail"      // report it and change nothing
	ConflictKeepBoth ConflictPolicy = "keep_both" // use a free name beside it
	ConflictReplace  ConflictPolicy = "replace"   // move the existing item to the trash
)

func (p ConflictPolicy) valid() bool {
	return p == ConflictFail || p == ConflictKeepBoth || p == ConflictReplace
}

// FileOutcome reports one item of a batch. Err is nil when the item succeeded.
type FileOutcome struct {
	Path    string // the requested path, or the original path of a trash entry
	Target  string // where the item is now, or the taken path of a conflict
	TrashID string // the entry created in, or restored from, the trash
	// ReplacedTrashID holds the item that ConflictReplace moved out of the way.
	ReplacedTrashID string
	Err             error
}

type TransferInput struct {
	Paths      []string
	Dest       string // an existing folder
	Name       string // optional new name for a single item
	OnConflict ConflictPolicy
}

// TrashEntry describes a deleted item that can be restored.
type TrashEntry struct {
	ID        string    `json:"id"`
	Path      string    `json:"path"`
	IsDir     bool      `json:"is_directory"`
	SizeBytes int64     `json:"size_bytes"`
	DeletedAt time.Time `json:"deleted_at"`
}

// fileBatch holds what the items of one request share. The server's exclusive
// data lock is held for its lifetime, so panel operations cannot interleave.
type fileBatch struct {
	s       *Store
	id      string
	root    *os.Root
	trash   *os.Root
	stopped bool
}

func (s *Store) openFileBatch(ctx context.Context, id string) (*fileBatch, func(), error) {
	unlock := s.lockWorld(id, true)
	srv, err := s.Get(ctx, id)
	if err != nil {
		unlock()
		return nil, nil, err
	}
	root, err := s.openDataRoot(id)
	if err != nil {
		unlock()
		return nil, nil, err
	}
	trash, err := s.openPanelDir(fileTrashDir, id)
	if err != nil {
		root.Close()
		unlock()
		return nil, nil, err
	}
	batch := &fileBatch{s: s, id: id, root: root, trash: trash, stopped: s.nbtStopped(ctx, srv)}
	return batch, func() { trash.Close(); root.Close(); unlock() }, nil
}

func checkBatchSize(items []string) error {
	if len(items) == 0 || len(items) > maxFileBatch {
		return ErrBatchSize
	}
	return nil
}

func validEntryName(name string) bool {
	return name != "" && name != "." && name != ".." && path.Base(name) == name && !strings.ContainsAny(name, "\\\x00")
}

// TransferFiles copies or moves items into a folder. Each item succeeds or
// fails on its own; an error is returned only when nothing was attempted.
func (s *Store) TransferFiles(ctx context.Context, id string, in TransferInput, move bool) ([]FileOutcome, error) {
	if err := checkBatchSize(in.Paths); err != nil {
		return nil, err
	}
	if in.Name != "" && (len(in.Paths) != 1 || !validEntryName(in.Name)) || !in.OnConflict.valid() {
		return nil, ErrInvalidPath
	}
	dest, err := safeRel(in.Dest)
	if err != nil {
		return nil, err
	}
	batch, done, err := s.openFileBatch(ctx, id)
	if err != nil {
		return nil, err
	}
	defer done()
	if err = storage.Check(batch.root, dest); err != nil {
		return nil, err
	}
	if info, err := batch.root.Lstat(dest); err != nil {
		return nil, err
	} else if !info.IsDir() {
		return nil, ErrInvalidPath
	}
	outcomes := make([]FileOutcome, 0, len(in.Paths))
	for _, source := range in.Paths {
		out := FileOutcome{Path: source}
		out.Err = batch.transfer(ctx, &out, dest, in, move)
		outcomes = append(outcomes, out)
	}
	return outcomes, nil
}

func (b *fileBatch) transfer(ctx context.Context, out *FileOutcome, dest string, in TransferInput, move bool) error {
	source, err := b.existing(out.Path)
	if err != nil {
		return err
	}
	name := in.Name
	if name == "" {
		name = path.Base(source)
	}
	target := path.Join(dest, name)
	replacing := in.OnConflict == ConflictReplace
	switch {
	case strings.HasPrefix(target, source+"/"): // a folder cannot go inside itself
		return ErrInvalidPath
	case replacing && strings.HasPrefix(source, target+"/"): // would trash the source too
		return ErrInvalidPath
	case target == source && (move || replacing):
		return ErrInvalidPath
	}
	if err = b.guardWorld(source, target); err != nil {
		return err
	}
	operation := storage.CopyTree
	if move {
		operation = storage.Move
	}
	err = b.place(target, in.OnConflict, out, func(target string) error {
		return operation(ctx, b.root, source, b.root, target)
	})
	if err == nil && move {
		b.s.moveFileHistory(ctx, b.id, source, out.Target)
	}
	return err
}

// existing cleans a requested path and requires a real entry below the root.
func (b *fileBatch) existing(rel string) (string, error) {
	rel, err := safeRel(rel)
	if err != nil || rel == "." {
		return "", ErrInvalidPath
	}
	if err = storage.Check(b.root, rel); err != nil {
		return "", err
	}
	_, err = b.root.Lstat(rel)
	return rel, err
}

// place runs publish at target, or handles the item already there as the policy
// asks. publish must never replace anything itself.
func (b *fileBatch) place(target string, policy ConflictPolicy, out *FileOutcome, publish func(string) error) error {
	out.Target = target
	if err := storage.Check(b.root, target); err != nil {
		return err
	}
	_, err := b.root.Lstat(target)
	if os.IsNotExist(err) {
		return publish(target)
	}
	if err != nil {
		return err
	}
	switch policy {
	case ConflictKeepBoth:
		if out.Target, err = b.freeName(target); err != nil {
			return err
		}
		return publish(out.Target)
	case ConflictReplace:
		return b.replace(target, out, publish)
	default:
		return storage.ErrExists
	}
}

// replace moves the existing item to the trash and puts it back if publishing
// fails. Those steps ignore cancellation, which must not strand the item.
func (b *fileBatch) replace(target string, out *FileOutcome, publish func(string) error) error {
	replaced, err := b.moveToTrash(context.Background(), target)
	out.ReplacedTrashID = replaced
	if err != nil {
		return fmt.Errorf("move existing item to trash: %w", err)
	}
	err = publish(target)
	if err == nil || errors.Is(err, storage.ErrPartialMove) {
		return err
	}
	if undo := storage.Move(context.Background(), b.trash, path.Join(replaced, trashItem), b.root, target); undo != nil {
		return fmt.Errorf("%w; the existing item stays in the trash: %w", err, undo)
	}
	out.ReplacedTrashID = ""
	_ = b.trash.RemoveAll(replaced)
	return err
}

func (b *fileBatch) freeName(target string) (string, error) {
	base := path.Base(target)
	ext := path.Ext(base)
	if ext == base {
		ext = "" // a dotfile has no extension
	}
	stem := strings.TrimSuffix(base, ext)
	for n := 2; n <= 1000; n++ {
		candidate := path.Join(path.Dir(target), fmt.Sprintf("%s (%d)%s", stem, n, ext))
		if _, err := b.root.Lstat(candidate); os.IsNotExist(err) {
			return candidate, nil
		} else if err != nil {
			return "", err
		}
	}
	return "", storage.ErrExists
}

// guardWorld applies the stopped-server rule of the world and NBT tools to any
// path that is, contains, or sits inside world data.
func (b *fileBatch) guardWorld(paths ...string) error {
	if b.stopped {
		return nil
	}
	return guardWorldPaths(b.root, paths...)
}

func guardWorldPaths(root *os.Root, paths ...string) error {
	for _, rel := range paths {
		world, err := touchesWorld(root, rel)
		if err != nil {
			return err
		}
		if world {
			return ErrWorldBusy
		}
	}
	return nil
}

var (
	worldMarkers    = []string{"level.dat", "level.dat_old", "session.lock", "uid.dat", worldConfigFile}
	regionFileTypes = []string{".mca", ".mcr", ".mcc"}
)

func touchesWorld(root *os.Root, rel string) (bool, error) {
	if ext := strings.ToLower(path.Ext(rel)); ext == ".dat" || ext == ".dat_old" || slices.Contains(regionFileTypes, ext) || path.Base(rel) == "session.lock" {
		return true, nil
	}
	for dir := rel; dir != "."; dir = path.Dir(dir) {
		for _, marker := range worldMarkers {
			if _, err := root.Lstat(path.Join(dir, marker)); err == nil {
				return true, nil
			}
		}
	}
	info, err := root.Lstat(rel)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil || !info.IsDir() {
		return false, err
	}
	found := false
	err = fs.WalkDir(storage.DirFS(root), rel, func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !entry.IsDir() && (slices.Contains(worldMarkers, entry.Name()) || slices.Contains(regionFileTypes, strings.ToLower(path.Ext(name)))) {
			found = true
			return fs.SkipAll
		}
		return nil
	})
	return found, err
}

// A trash entry is a folder holding the item and the facts needed to restore it.
const (
	trashItem = "item"
	trashMeta = "entry.json"
)

// moveToTrash returns an entry ID with an error only when the trash holds the
// single complete copy of a partially removed item.
func (b *fileBatch) moveToTrash(ctx context.Context, rel string) (string, error) {
	info, err := b.root.Lstat(rel)
	if err != nil {
		return "", err
	}
	entry := TrashEntry{ID: uuid.NewString(), Path: rel, IsDir: info.IsDir(), SizeBytes: treeSize(b.root, rel), DeletedAt: time.Now().UTC()}
	meta, err := json.Marshal(entry)
	if err != nil {
		return "", err
	}
	// The record goes first, so an interrupted move never leaves an item that
	// the trash cannot list.
	if _, err = storage.Write(ctx, b.trash, path.Join(entry.ID, trashMeta), strings.NewReader(string(meta)), 1<<20, 0600); err == nil {
		err = storage.Move(ctx, b.root, rel, b.trash, path.Join(entry.ID, trashItem))
	}
	if errors.Is(err, storage.ErrPartialMove) {
		return entry.ID, err
	}
	if err != nil {
		_ = b.trash.RemoveAll(entry.ID)
		return "", err
	}
	return entry.ID, nil
}

// treeSize is informational, so entries that cannot be read count as zero.
func treeSize(root *os.Root, rel string) int64 {
	var total int64
	_ = fs.WalkDir(storage.DirFS(root), rel, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if info, err := entry.Info(); err == nil && info.Mode().IsRegular() {
			total += info.Size()
		}
		return nil
	})
	return total
}

// TrashFiles moves items to the server's trash, one outcome per item.
func (s *Store) TrashFiles(ctx context.Context, id string, paths []string) ([]FileOutcome, error) {
	if err := checkBatchSize(paths); err != nil {
		return nil, err
	}
	batch, done, err := s.openFileBatch(ctx, id)
	if err != nil {
		return nil, err
	}
	defer done()
	outcomes := make([]FileOutcome, 0, len(paths))
	for _, requested := range paths {
		out := FileOutcome{Path: requested}
		var rel string
		if rel, out.Err = batch.existing(requested); out.Err == nil {
			if out.Err = batch.guardWorld(rel); out.Err == nil {
				out.TrashID, out.Err = batch.moveToTrash(ctx, rel)
			}
		}
		outcomes = append(outcomes, out)
	}
	return outcomes, nil
}

func readTrashEntry(trash *os.Root, id string) (TrashEntry, error) {
	if _, err := uuid.Parse(id); err != nil || !storage.ValidID(id) {
		return TrashEntry{}, ErrInvalidPath
	}
	data, err := readContainedFile(trash, path.Join(id, trashMeta), 1<<20)
	if err != nil {
		return TrashEntry{}, err
	}
	var entry TrashEntry
	if err = json.Unmarshal(data, &entry); err != nil {
		return TrashEntry{}, fmt.Errorf("read trash entry: %w", err)
	}
	if entry.Path, err = safeRel(entry.Path); err != nil || entry.Path == "." {
		return TrashEntry{}, ErrInvalidPath
	}
	entry.ID = id
	_, err = trash.Lstat(path.Join(id, trashItem))
	return entry, err
}

// ListTrash returns restorable items, most recently deleted first.
func (s *Store) ListTrash(ctx context.Context, id string) ([]TrashEntry, error) {
	unlock := s.lockWorld(id, false)
	defer unlock()
	if _, err := s.Get(ctx, id); err != nil {
		return nil, err
	}
	trash, err := s.openPanelDir(fileTrashDir, id)
	if err != nil {
		return nil, err
	}
	defer trash.Close()
	dirs, err := fs.ReadDir(trash.FS(), ".")
	if err != nil {
		return nil, err
	}
	entries := []TrashEntry{}
	for _, dir := range dirs {
		// An interrupted delete can leave a record without an item.
		if entry, err := readTrashEntry(trash, dir.Name()); err == nil {
			entries = append(entries, entry)
		}
	}
	slices.SortFunc(entries, func(a, b TrashEntry) int { return b.DeletedAt.Compare(a.DeletedAt) })
	return entries, nil
}

// RestoreTrash returns items to where they were deleted from.
func (s *Store) RestoreTrash(ctx context.Context, id string, trashIDs []string, policy ConflictPolicy) ([]FileOutcome, error) {
	if err := checkBatchSize(trashIDs); err != nil {
		return nil, err
	}
	if !policy.valid() {
		return nil, ErrInvalidPath
	}
	batch, done, err := s.openFileBatch(ctx, id)
	if err != nil {
		return nil, err
	}
	defer done()
	outcomes := make([]FileOutcome, 0, len(trashIDs))
	for _, trashID := range trashIDs {
		out := FileOutcome{TrashID: trashID}
		out.Err = batch.restore(ctx, &out, policy)
		outcomes = append(outcomes, out)
	}
	return outcomes, nil
}

func (b *fileBatch) restore(ctx context.Context, out *FileOutcome, policy ConflictPolicy) error {
	entry, err := readTrashEntry(b.trash, out.TrashID)
	if err != nil {
		return err
	}
	out.Path = entry.Path
	item := path.Join(entry.ID, trashItem)
	if !b.stopped {
		if world, err := touchesWorld(b.trash, item); err != nil {
			return err
		} else if world {
			return ErrWorldBusy
		}
	}
	if err = b.guardWorld(entry.Path); err != nil {
		return err
	}
	if err = storage.Check(b.root, entry.Path); err != nil {
		return err
	}
	if err = b.root.MkdirAll(path.Dir(entry.Path), 0755); err != nil {
		return err
	}
	err = b.place(entry.Path, policy, out, func(target string) error {
		return storage.Move(ctx, b.trash, item, b.root, target)
	})
	if err != nil {
		return err
	}
	_ = b.trash.RemoveAll(entry.ID) // an entry without its item is never listed
	return nil
}

// PurgeTrash permanently deletes one trash entry.
func (s *Store) PurgeTrash(ctx context.Context, id, trashID string) error {
	batch, done, err := s.openFileBatch(ctx, id)
	if err != nil {
		return err
	}
	defer done()
	if _, err = readTrashEntry(batch.trash, trashID); err != nil {
		return err
	}
	return batch.trash.RemoveAll(trashID)
}
