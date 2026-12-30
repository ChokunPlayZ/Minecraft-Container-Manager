//go:build unix

package storage

import (
	"io/fs"
	"os"
	"syscall"
)

// keepOwner gives a replacement the owner of the original where the panel is
// allowed to, so the container user can still access it. It is best effort.
func keepOwner(f *os.File, original fs.FileInfo) {
	if stat, ok := original.Sys().(*syscall.Stat_t); ok {
		_ = f.Chown(int(stat.Uid), int(stat.Gid))
	}
}
