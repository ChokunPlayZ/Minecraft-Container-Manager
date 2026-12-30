package api

import (
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/mcm-panel/mcm/internal/outbound"
	"github.com/mcm-panel/mcm/internal/servers"
	"github.com/mcm-panel/mcm/internal/storage"
)

// Normalize a client-supplied relative path by stripping a leading slash so it
// is always treated as relative to the server's data directory.
func normalizeRel(rel string) string {
	return strings.TrimPrefix(rel, "/")
}

// attachment builds a Content-Disposition value, quoting or encoding the name
// as needed.
func attachment(filename string) string {
	if value := mime.FormatMediaType("attachment", map[string]string{"filename": filename}); value != "" {
		return value
	}
	return "attachment"
}

// handleListFiles lists a directory inside the server's data dir.
func (s *Server) handleListFiles(w http.ResponseWriter, r *http.Request) {
	rel := normalizeRel(r.URL.Query().Get("path"))
	res, err := s.servers.ListFiles(r.PathValue("id"), rel)
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// handleDownloadFile streams a file from the server's data dir.
func (s *Server) handleDownloadFile(w http.ResponseWriter, r *http.Request) {
	rel := normalizeRel(r.URL.Query().Get("path"))
	handle, name, err := s.servers.OpenFileForDownload(r.PathValue("id"), rel)
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	defer handle.Close()

	info, err := handle.Stat()
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	w.Header().Set("Content-Disposition", attachment(filepath.Base(name)))
	http.ServeContent(w, r, name, info.ModTime(), handle)
}

// handleReadFileContent returns a file's text content for the web editor.
func (s *Server) handleReadFileContent(w http.ResponseWriter, r *http.Request) {
	rel := normalizeRel(r.URL.Query().Get("path"))
	content, err := s.servers.ReadFileSnapshot(r.PathValue("id"), rel)
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, content)
}

// handleWriteFileContent saves text content to a file in the server data dir,
// creating the file and any parent directories as needed.
func (s *Server) handleWriteFileContent(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Path             string  `json:"path"`
		Content          string  `json:"content"`
		ExpectedRevision *string `json:"expected_revision"`
	}
	if err := decodeJSONLimit(w, r, &in, servers.MaxEditRequestBytes); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	var expected []string
	if in.ExpectedRevision != nil {
		expected = append(expected, *in.ExpectedRevision)
	}
	entry, err := s.servers.WriteFileContent(r.PathValue("id"), normalizeRel(in.Path), in.Content, expected...)
	if err != nil {
		mayRead := s.currentUser(r).Can("files.read", r.PathValue("id"))
		if writeFileConflict(w, err, mayRead) {
			return
		}
		s.writeFileErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, entry)
}

// writeFileConflict answers a save that was based on an outdated revision, and
// reports whether err was one.
func writeFileConflict(w http.ResponseWriter, err error, includeCurrent bool) bool {
	var conflict *servers.FileConflictError
	if !errors.As(err, &conflict) {
		return false
	}
	body := map[string]any{"error": map[string]string{
		"code": "file_changed", "message": "This file changed on the server. Compare the versions before saving.",
	}}
	if includeCurrent {
		body["current"] = conflict.Current
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusConflict, body)
	return true
}

// handleListFileVersions lists the saved versions of a text file.
func (s *Server) handleListFileVersions(w http.ResponseWriter, r *http.Request) {
	versions, err := s.servers.ListFileVersions(r.Context(), r.PathValue("id"), normalizeRel(r.URL.Query().Get("path")))
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"versions": versions})
}

// handleReadFileVersion returns the text of one saved version.
func (s *Server) handleReadFileVersion(w http.ResponseWriter, r *http.Request) {
	version, err := strconv.ParseInt(r.PathValue("version"), 10, 64)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid version")
		return
	}
	content, err := s.servers.ReadFileVersion(r.Context(), r.PathValue("id"), normalizeRel(r.URL.Query().Get("path")), version)
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, content)
}

// fileOutcome is one item of a batch response. Batches answer 200 even when
// items fail, because the others have already been changed.
type fileOutcome struct {
	Path            string `json:"path"`
	Target          string `json:"target,omitempty"`
	TrashID         string `json:"trash_id,omitempty"`
	ReplacedTrashID string `json:"replaced_trash_id,omitempty"`
	Status          string `json:"status"` // done, conflict or failed
	Code            string `json:"code,omitempty"`
	Message         string `json:"message,omitempty"`
}

func (s *Server) writeFileOutcomes(w http.ResponseWriter, r *http.Request, outcomes []servers.FileOutcome, err error) {
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	results := make([]fileOutcome, 0, len(outcomes))
	for _, item := range outcomes {
		result := fileOutcome{Path: item.Path, Target: item.Target, TrashID: item.TrashID, ReplacedTrashID: item.ReplacedTrashID, Status: "done"}
		if item.Err != nil {
			s.logFileErr(r, item.Err)
			_, result.Code, result.Message = fileErrorInfo(item.Err)
			result.Status = "failed"
			if errors.Is(item.Err, storage.ErrExists) {
				result.Status = "conflict"
			}
		}
		results = append(results, result)
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": results})
}

// conflictPolicy defaults to changing nothing.
func conflictPolicy(value string) servers.ConflictPolicy {
	if value == "" {
		return servers.ConflictFail
	}
	return servers.ConflictPolicy(value)
}

// handleTransferFiles copies or moves files and folders within a server.
func (s *Server) handleTransferFiles(move bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Paths      []string `json:"paths"`
			Dest       string   `json:"dest"`
			Name       string   `json:"name"`
			OnConflict string   `json:"on_conflict"`
		}
		if err := decodeJSON(w, r, &in); err != nil {
			writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
			return
		}
		outcomes, err := s.servers.TransferFiles(r.Context(), r.PathValue("id"), servers.TransferInput{
			Paths: in.Paths, Dest: normalizeRel(in.Dest), Name: in.Name, OnConflict: conflictPolicy(in.OnConflict),
		}, move)
		s.writeFileOutcomes(w, r, outcomes, err)
	}
}

// handleTrashFiles moves files and folders to the server's trash.
func (s *Server) handleTrashFiles(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Paths []string `json:"paths"`
	}
	if err := decodeJSON(w, r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	outcomes, err := s.servers.TrashFiles(r.Context(), r.PathValue("id"), in.Paths)
	s.writeFileOutcomes(w, r, outcomes, err)
}

// handleListTrash lists deleted files and folders that can be restored.
func (s *Server) handleListTrash(w http.ResponseWriter, r *http.Request) {
	entries, err := s.servers.ListTrash(r.Context(), r.PathValue("id"))
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"entries": entries})
}

// handleRestoreTrash returns deleted items to their original locations.
func (s *Server) handleRestoreTrash(w http.ResponseWriter, r *http.Request) {
	var in struct {
		IDs        []string `json:"ids"`
		OnConflict string   `json:"on_conflict"`
	}
	if err := decodeJSON(w, r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	outcomes, err := s.servers.RestoreTrash(r.Context(), r.PathValue("id"), in.IDs, conflictPolicy(in.OnConflict))
	s.writeFileOutcomes(w, r, outcomes, err)
}

// handlePurgeTrash permanently deletes one trash entry.
func (s *Server) handlePurgeTrash(w http.ResponseWriter, r *http.Request) {
	if err := s.servers.PurgeTrash(r.Context(), r.PathValue("id"), r.PathValue("trashId")); err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleUploadFile saves one or more uploaded files into the server's data dir.
// The multipart request may carry multiple "file" fields, which are all saved
// into the same destination directory.
func (s *Server) handleUploadFile(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, storage.MaxUploadBytes+(1<<20))
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "could not parse upload")
		return
	}
	dir := normalizeRel(r.URL.Query().Get("dir"))
	files := r.MultipartForm.File["file"]
	if len(files) == 0 {
		writeError(w, http.StatusBadRequest, "invalid_request", "missing file field")
		return
	}
	entries := make([]servers.FileEntry, 0, len(files))
	for _, fh := range files {
		file, err := fh.Open()
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid_request", "could not read uploaded file")
			return
		}
		// The reader must be closed after each upload to avoid leaking the temp
		// file backing a large multipart part.
		entry, uerr := s.servers.UploadFile(r.PathValue("id"), dir, fh.Filename, file)
		_ = file.Close()
		if uerr != nil {
			s.writeFileErr(w, r, uerr)
			return
		}
		entries = append(entries, entry)
	}
	writeJSON(w, http.StatusCreated, entries)
}

// handleArchiveFile zips one or more files or directories.
func (s *Server) handleArchiveFile(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Sources []string `json:"sources"`
		Source  string   `json:"source"`
		Dir     string   `json:"dir"`
		Name    string   `json:"name"`
	}
	if err := decodeJSON(w, r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	sources := in.Sources
	if len(sources) == 0 && in.Source != "" {
		sources = []string{in.Source}
	}
	if len(sources) == 0 {
		writeError(w, http.StatusBadRequest, "invalid_request", "source or sources is required")
		return
	}
	entry, err := s.servers.ArchiveMultiple(r.PathValue("id"), sources, in.Dir, in.Name)
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, entry)
}

// handleUnzipFile extracts a zip archive into a destination directory.
func (s *Server) handleUnzipFile(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Archive string `json:"archive"`
		Dest    string `json:"dest"`
	}
	if err := decodeJSON(w, r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	count, err := s.servers.UnzipContext(r.Context(), r.PathValue("id"), in.Archive, in.Dest)
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "count": count})
}

// handleDownloadFromURL downloads a file from a URL into the server's data dir.
func (s *Server) handleDownloadFromURL(w http.ResponseWriter, r *http.Request) {
	var in struct {
		URL  string `json:"url"`
		Dir  string `json:"dir"`
		Name string `json:"name"`
	}
	if err := decodeJSON(w, r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	entry, err := s.servers.DownloadFromURL(r.PathValue("id"), in.URL, in.Dir, in.Name)
	if err != nil {
		if errors.Is(err, outbound.ErrBlockedAddress) {
			writeError(w, http.StatusBadRequest, "blocked_address", outbound.ErrBlockedAddress.Error())
			return
		}
		if errors.Is(err, servers.ErrDownloadFailed) {
			writeError(w, http.StatusBadGateway, "download_failed",
				"Couldn't download from that URL. Check the link and try again.")
			return
		}
		s.writeFileErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, entry)
}

// handleDeleteFile deletes a file or directory within the server's data dir.
func (s *Server) handleDeleteFile(w http.ResponseWriter, r *http.Request) {
	rel := normalizeRel(r.URL.Query().Get("path"))
	if err := s.servers.DeleteFile(r.PathValue("id"), rel); err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleMkdir creates a directory within the server's data dir.
func (s *Server) handleMkdir(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Path string `json:"path"`
	}
	if err := decodeJSON(w, r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	entry, err := s.servers.Mkdir(r.PathValue("id"), in.Path)
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, entry)
}

// handleRenameFile renames a path within its folder. With no_replace, a taken
// name is reported instead of being overwritten.
func (s *Server) handleRenameFile(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Path      string `json:"path"`
		Name      string `json:"name"`
		NoReplace bool   `json:"no_replace"`
	}
	if err := decodeJSON(w, r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	rename := s.servers.Rename
	if in.NoReplace {
		rename = s.servers.RenameExclusive
	}
	entry, err := rename(r.PathValue("id"), in.Path, in.Name)
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, entry)
}

func (s *Server) logFileErr(r *http.Request, err error) {
	if s.logger != nil {
		s.logger.Printf("file operation failed server=%q method=%s path=%q err=%q",
			r.PathValue("id"), r.Method, r.URL.Path, err.Error())
	}
}

// writeFileErr logs the underlying failure before mapping it to a friendly
// response. Filesystem paths and low-level details stay in the backend logs.
func (s *Server) writeFileErr(w http.ResponseWriter, r *http.Request, err error) {
	s.logFileErr(r, err)
	status, code, message := fileErrorInfo(err)
	writeError(w, status, code, message)
}

func fileErrorInfo(err error) (status int, code, message string) {
	switch {
	case errors.Is(err, storage.ErrPartialMove):
		return http.StatusInternalServerError, "partially_moved",
			"The item was copied to its new location, but the original couldn't be fully removed. Check both before trying again."
	case errors.Is(err, servers.ErrNotFound):
		return http.StatusNotFound, "not_found", "server not found"
	case errors.Is(err, servers.ErrInvalidPath), errors.Is(err, storage.ErrUnsafe):
		return http.StatusBadRequest, "invalid_path", "That path isn't valid."
	case errors.Is(err, servers.ErrNotFound), errors.Is(err, servers.ErrPathNotFound), errors.Is(err, fs.ErrNotExist):
		return http.StatusNotFound, "not_found", "That file or folder doesn't exist."
	case errors.Is(err, servers.ErrIsDirectory), errors.Is(err, syscall.EISDIR):
		return http.StatusBadRequest, "is_directory", "That entry is a folder, not a file."
	case errors.Is(err, syscall.ENOTDIR):
		return http.StatusBadRequest, "invalid_path", "A folder in that path is a file."
	case errors.Is(err, fs.ErrPermission):
		return http.StatusForbidden, "permission_denied",
			"MCM doesn't have permission to access this file or folder. Check its ownership and permissions."
	case errors.Is(err, syscall.EROFS):
		return http.StatusInternalServerError, "read_only_filesystem",
			"The server's storage is read-only. Mount it with write access and try again."
	case errors.Is(err, syscall.ENOSPC), errors.Is(err, syscall.EDQUOT):
		return http.StatusInsufficientStorage, "insufficient_storage",
			"The server's storage is full or its disk quota has been reached. Free up space and try again."
	case errors.Is(err, storage.ErrExists):
		return http.StatusConflict, "already_exists", "An item with that name already exists there."
	case errors.Is(err, servers.ErrWorldBusy):
		return http.StatusConflict, "world_busy", "Stop the server and wait for active tasks to finish before changing world data."
	case errors.Is(err, servers.ErrNotText):
		return http.StatusUnsupportedMediaType, "not_text",
			"This file isn't UTF-8 text, so editing it here could damage it. Download it and edit locally instead."
	case errors.Is(err, servers.ErrBatchSize):
		return http.StatusBadRequest, "invalid_request", "Choose between 1 and 1,000 items."
	case errors.Is(err, servers.ErrInvalidArchive):
		return http.StatusBadRequest, "invalid_archive", "That file isn't a valid zip archive."
	case errors.Is(err, servers.ErrReadTooLarge):
		return http.StatusRequestEntityTooLarge, "too_large",
			"That file is too large to edit in the browser. Download it and edit locally instead."
	case errors.Is(err, io.ErrShortBuffer), errors.Is(err, io.ErrUnexpectedEOF):
		return http.StatusBadRequest, "invalid_archive", "That zip archive couldn't be read."
	default:
		return http.StatusInternalServerError, "internal",
			"Something went wrong while handling your request."
	}
}
