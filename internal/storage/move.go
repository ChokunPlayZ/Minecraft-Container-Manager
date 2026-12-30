package storage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"

	"github.com/google/uuid"
)

var (
	// ErrExists means the destination is taken. Nothing was changed.
	ErrExists = errors.New("destination already exists")
	// ErrPartialMove means the destination is complete, but the original could
	// not be fully removed.
	ErrPartialMove = errors.New("the item was copied, but the original could not be fully removed")

	errCrossDevice = errors.New("rename crosses filesystems")
)

// Move renames an entry without ever replacing the destination. The two roots
// may differ, and entries on another filesystem are copied before removal.
func Move(ctx context.Context, src *os.Root, srcName string, dst *os.Root, dstName string) error {
	srcName, dstName, err := checkPair(src, srcName, dst, dstName)
	if err != nil {
		return err
	}
	if err = renameExclusive(src, srcName, dst, dstName); !errors.Is(err, errCrossDevice) {
		return err
	}
	if err = CopyTree(ctx, src, srcName, dst, dstName); err != nil {
		return err
	}
	if err = src.RemoveAll(srcName); err != nil {
		return fmt.Errorf("%w: %w", ErrPartialMove, err)
	}
	return nil
}

// CopyTree copies a file or folder, keeping permissions and modification times.
// The copy is staged beside the destination and appears there only once
// complete. Links and special files are rejected rather than skipped.
func CopyTree(ctx context.Context, src *os.Root, srcName string, dst *os.Root, dstName string) error {
	srcName, dstName, err := checkPair(src, srcName, dst, dstName)
	if err != nil {
		return err
	}
	stage := path.Join(path.Dir(dstName), ".mcm-copy-"+uuid.NewString())
	defer dst.RemoveAll(stage)
	if err = copyEntry(ctx, src, srcName, dst, stage); err != nil {
		return err
	}
	err = renameExclusive(dst, stage, dst, dstName)
	if !errors.Is(err, errCrossDevice) {
		return err
	}
	// Only platforms without an exclusive rename get here.
	if _, err = dst.Lstat(dstName); err == nil {
		return ErrExists
	} else if !os.IsNotExist(err) {
		return err
	}
	return dst.Rename(stage, dstName)
}

func checkPair(src *os.Root, srcName string, dst *os.Root, dstName string) (string, string, error) {
	srcName, err := Clean(srcName)
	if err != nil || srcName == "." {
		return "", "", ErrUnsafe
	}
	dstName, err = Clean(dstName)
	if err != nil || dstName == "." {
		return "", "", ErrUnsafe
	}
	if err = Check(src, srcName); err != nil {
		return "", "", err
	}
	return srcName, dstName, Check(dst, dstName)
}

func copyEntry(ctx context.Context, src *os.Root, from string, dst *os.Root, to string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	info, err := src.Lstat(from)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%w: %s is a link or special file", ErrUnsafe, from)
		}
		return copyRegular(ctx, src, from, dst, to)
	}
	if err = dst.Mkdir(to, 0700); err != nil {
		return err
	}
	entries, err := fs.ReadDir(DirFS(src), from)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if err = copyEntry(ctx, src, path.Join(from, entry.Name()), dst, path.Join(to, entry.Name())); err != nil {
			return err
		}
	}
	dir, err := openNonblocking(dst, to)
	if err != nil {
		return err
	}
	defer dir.Close()
	keepOwner(dir, info)
	if err = dir.Chmod(info.Mode().Perm()); err != nil {
		return err
	}
	return dst.Chtimes(to, info.ModTime(), info.ModTime())
}

func copyRegular(ctx context.Context, src *os.Root, from string, dst *os.Root, to string) error {
	in, err := OpenListedRegular(src, from)
	if err != nil {
		return err
	}
	defer in.Close()
	info, err := in.Stat()
	if err != nil {
		return err
	}
	out, err := dst.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer out.Close()
	if _, err = io.Copy(out, &contextReader{ctx, in}); err != nil {
		return err
	}
	keepOwner(out, info)
	if err = out.Chmod(info.Mode().Perm()); err != nil {
		return err
	}
	if err = out.Sync(); err != nil {
		return err
	}
	if err = out.Close(); err != nil {
		return err
	}
	return dst.Chtimes(to, info.ModTime(), info.ModTime())
}
