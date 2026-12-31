//go:build !unix

package storage

import (
	"io/fs"
	"os"
)

func keepOwner(*os.File, fs.FileInfo) {}
