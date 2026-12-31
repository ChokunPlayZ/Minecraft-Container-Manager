//go:build linux || darwin

package storage

import (
	"errors"
	"os"
	"path"

	"golang.org/x/sys/unix"
)

// renameExclusive opens both parents through their roots, so a folder swapped
// for a link by code inside the container cannot redirect the rename.
func renameExclusive(src *os.Root, srcName string, dst *os.Root, dstName string) error {
	from, err := openNonblocking(src, path.Dir(srcName))
	if err != nil {
		return err
	}
	defer from.Close()
	to, err := openNonblocking(dst, path.Dir(dstName))
	if err != nil {
		return err
	}
	defer to.Close()
	fromFD, toFD := int(from.Fd()), int(to.Fd())
	oldName, newName := path.Base(srcName), path.Base(dstName)

	err = renameNoReplace(fromFD, oldName, toFD, newName)
	if errors.Is(err, unix.EINVAL) || errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.ENOTSUP) {
		// The filesystem has no exclusive rename, so check first.
		var stat unix.Stat_t
		if err = unix.Fstatat(toFD, newName, &stat, unix.AT_SYMLINK_NOFOLLOW); err == nil {
			return ErrExists
		} else if !errors.Is(err, unix.ENOENT) {
			return err
		}
		err = unix.Renameat(fromFD, oldName, toFD, newName)
	}
	switch {
	case errors.Is(err, unix.EEXIST):
		return ErrExists
	case errors.Is(err, unix.EXDEV):
		return errCrossDevice
	}
	return err
}
