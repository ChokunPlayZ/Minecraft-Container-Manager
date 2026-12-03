//go:build !linux && !darwin

package storage

import "math"

// AvailableBytes cannot measure free space on this platform, so writes are
// limited only by the filesystem itself.
func AvailableBytes(string) (int64, error) { return math.MaxInt64, nil }
