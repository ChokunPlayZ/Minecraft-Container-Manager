package servers

import (
	"archive/zip"
	"context"
	"crypto/md5"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"fmt"
	"github.com/mcm-panel/mcm/internal/storage"
	"hash"
	"io"
	"os"
	"strings"
)

// validateArtifact checks the ZIP directory, every member CRC and declared hashes
// before an artifact can replace an installed jar.
// It opens by host path, so it is only for jars no container can touch.
func validateArtifact(ctx context.Context, file string, hashes map[string]string) error {
	f, err := os.Open(file)
	if err != nil {
		return fmt.Errorf("%w: invalid JAR archive", ErrInvalidModName)
	}
	defer f.Close()
	return validateArtifactFile(ctx, f, hashes)
}

// validateArtifactFile is validateArtifact for an already opened jar.
func validateArtifactFile(ctx context.Context, f *os.File, hashes map[string]string) error {
	info, err := f.Stat()
	if err != nil {
		return err
	}
	zr, err := zip.NewReader(f, info.Size())
	if err != nil {
		return fmt.Errorf("%w: invalid JAR archive", ErrInvalidModName)
	}
	if len(zr.File) == 0 || len(zr.File) > storage.MaxArchiveEntries {
		return ErrInvalidModName
	}
	var total int64
	for _, entry := range zr.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !entry.Mode().IsRegular() && !entry.FileInfo().IsDir() {
			return ErrInvalidModName
		}
		if entry.FileInfo().IsDir() {
			continue
		}
		rc, err := entry.Open()
		if err != nil {
			return err
		}
		n, err := storage.Copy(ctx, io.Discard, rc, 1<<30-total)
		rc.Close()
		total += n
		if err != nil {
			return fmt.Errorf("%w: corrupt or oversized JAR", ErrInvalidModName)
		}
	}
	return verifyArtifactHashes(ctx, f, info.Size(), hashes)
}
func verifyArtifactHashes(ctx context.Context, src io.ReaderAt, size int64, hashes map[string]string) error {
	for algorithm, expected := range hashes {
		if expected == "" {
			continue
		}
		var h hash.Hash
		switch algorithm {
		case "md5":
			h = md5.New()
		case "sha1":
			h = sha1.New()
		case "sha256":
			h = sha256.New()
		case "sha512":
			h = sha512.New()
		default:
			continue
		}
		if _, err := storage.Copy(ctx, h, io.NewSectionReader(src, 0, size), maxDownloadBytes); err != nil {
			return err
		}
		if !strings.EqualFold(expected, hex.EncodeToString(h.Sum(nil))) {
			return fmt.Errorf("%w: artifact %s checksum mismatch", ErrDownloadFailed, algorithm)
		}
	}
	return nil
}
