//go:build !linux && !darwin

package storage

import (
	"errors"
	"math"
)

// AvailableBytes cannot measure free space on this platform, so writes are
// limited only by the filesystem itself.
func AvailableBytes(string) (int64, error) { return math.MaxInt64, nil }

// DiskSpace cannot measure filesystems on this platform.
func DiskSpace(string) (DiskUsage, error) {
	return DiskUsage{}, errors.New("filesystem space reporting is unavailable on this platform")
}
