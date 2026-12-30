//go:build !linux && !darwin

package storage

import "os"

// renameExclusive is unavailable here; callers copy and then rename in place.
func renameExclusive(*os.Root, string, *os.Root, string) error { return errCrossDevice }
