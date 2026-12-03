//go:build linux || darwin

package storage

import (
	"math"
	"syscall"
)

// AvailableBytes reports how much an unprivileged process can still write to
// the filesystem that holds path.
func AvailableBytes(path string) (int64, error) {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(path, &stat); err != nil {
		return 0, err
	}
	blocks, size := uint64(stat.Bavail), uint64(stat.Bsize)
	if size != 0 && blocks > math.MaxInt64/size {
		return math.MaxInt64, nil
	}
	return int64(blocks * size), nil
}
