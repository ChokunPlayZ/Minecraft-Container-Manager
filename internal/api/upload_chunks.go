package api

import (
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"time"

	"github.com/mcm-panel/mcm/internal/storage"
)

// maxUploadChunkBytes keeps each request under Cloudflare's 100 MB body limit.
const maxUploadChunkBytes = 96 << 20

var uploadIDPattern = regexp.MustCompile(`^[a-f0-9]{32}$`)

func (s *Server) uploadStagingDir() string {
	if s.cfg != nil && s.cfg.DataDir != "" {
		return filepath.Join(s.cfg.DataDir, "upload-staging")
	}
	return filepath.Join(os.TempDir(), "mcm-upload-staging")
}

// handleUploadChunk receives one file in sequential raw-body chunks so files
// larger than a proxy's request limit can be uploaded. Each chunk is appended
// to a staging file; the last chunk moves the file into the server through the
// same path as a normal upload.
func (s *Server) handleUploadChunk(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	uploadID, name := q.Get("upload_id"), q.Get("name")
	offset, offErr := strconv.ParseInt(q.Get("offset"), 10, 64)
	total, totalErr := strconv.ParseInt(q.Get("total"), 10, 64)
	if !uploadIDPattern.MatchString(uploadID) || name == "" || path.Base(name) != name || offErr != nil || totalErr != nil ||
		offset < 0 || total <= 0 || total > storage.MaxUploadBytes || offset >= total {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid chunk parameters")
		return
	}
	staging := s.uploadStagingDir()
	if err := os.MkdirAll(staging, 0o700); err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	removeStaleUploads(staging, 24*time.Hour)
	tmpPath := filepath.Join(staging, uploadID)

	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		s.writeFileErr(w, r, err)
		return
	}
	if info.Size() != offset {
		f.Close()
		writeError(w, http.StatusConflict, "offset_mismatch", "upload offset does not match received bytes")
		return
	}
	if _, err := f.Seek(offset, 0); err != nil {
		f.Close()
		s.writeFileErr(w, r, err)
		return
	}
	limit := min(int64(maxUploadChunkBytes), total-offset)
	n, err := f.ReadFrom(http.MaxBytesReader(w, r.Body, limit))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		// Drop the partial chunk so the client can retry from the same offset.
		_ = os.Truncate(tmpPath, offset)
		writeError(w, http.StatusBadRequest, "invalid_request", "could not read upload chunk")
		return
	}
	received := offset + n
	if received < total {
		writeJSON(w, http.StatusAccepted, map[string]int64{"received": received})
		return
	}

	defer os.Remove(tmpPath)
	src, err := os.Open(tmpPath)
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	defer src.Close()
	entry, err := s.servers.UploadFile(r.PathValue("id"), normalizeRel(q.Get("dir")), name, src)
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, entry)
}

// removeStaleUploads deletes staging files from abandoned uploads.
func removeStaleUploads(dir string, maxAge time.Duration) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-maxAge)
	for _, e := range entries {
		if info, err := e.Info(); err == nil && info.ModTime().Before(cutoff) {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}
