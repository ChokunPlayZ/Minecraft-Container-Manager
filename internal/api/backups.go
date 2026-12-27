package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/mcm-panel/mcm/internal/backups"
	"github.com/mcm-panel/mcm/internal/servers"
	"github.com/mcm-panel/mcm/internal/storage"
)

func (s *Server) handleBackupServer(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.servers.Get(r.Context(), id); err != nil {
		s.writeServerErr(w, err)
		return
	}
	var body struct {
		Name    string `json:"name"`
		Storage string `json:"storage"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	b, err := s.backups.Backup(context.WithoutCancel(r.Context()), id, body.Name, body.Storage)
	if err != nil {
		s.writeBackupErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, b)
}

func (s *Server) handleBackupProgress(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.servers.Get(r.Context(), id); err != nil {
		s.writeServerErr(w, err)
		return
	}
	prog := s.backups.GetProgress(id)
	if prog == nil {
		writeJSON(w, http.StatusOK, map[string]any{"active": false})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"active":   true,
		"progress": prog,
	})
}

func (s *Server) handleBackupEvents(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.servers.Get(r.Context(), id); err != nil {
		s.writeServerErr(w, err)
		return
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "internal", "streaming unsupported")
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	ch, cancel := s.backups.SubscribeProgress(id)
	defer cancel()

	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			fmt.Fprintf(w, ": keepalive\n\n")
			flusher.Flush()
		case prog, ok := <-ch:
			if !ok {
				return
			}
			data, err := json.Marshal(prog)
			if err != nil {
				continue
			}
			fmt.Fprintf(w, "data: %s\n\n", data)
			flusher.Flush()
		}
	}
}

func (s *Server) handleUploadBackup(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.servers.Get(r.Context(), id); err != nil {
		s.writeServerErr(w, err)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, (2<<30)+(1<<20))
	if err := r.ParseMultipartForm(8 << 20); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "failed to parse upload")
		return
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "missing file parameter")
		return
	}
	defer file.Close()

	name := r.FormValue("name")
	if name == "" && header != nil {
		name = strings.TrimSuffix(header.Filename, filepath.Ext(header.Filename))
		name = strings.TrimSuffix(name, ".tar")
	}
	target := r.FormValue("storage")

	b, err := s.backups.UploadBackup(context.WithoutCancel(r.Context()), id, name, file, header.Size, target)
	if err != nil {
		s.writeBackupErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, b)
}

func (s *Server) handleListBackups(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.servers.Get(r.Context(), id); err != nil {
		s.writeServerErr(w, err)
		return
	}
	list, err := s.backups.List(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "could not list backups")
		return
	}
	trash, err := s.backups.ListTrash(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "could not list backup trash")
		return
	}
	policy, err := s.backups.GetPolicy(r.Context(), id)
	if err != nil {
		s.writeBackupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"backups": list, "trash": trash, "policy": policy})
}

func (s *Server) handleRestoreBackup(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.servers.Get(r.Context(), id); err != nil {
		s.writeServerErr(w, err)
		return
	}
	backup, err := s.backups.Get(r.Context(), r.PathValue("backupId"))
	if err != nil {
		s.writeBackupErr(w, err)
		return
	}
	if backup.ServerID != id {
		writeError(w, http.StatusBadRequest, "backup_server_mismatch", "backup belongs to a different server")
		return
	}
	if err := s.backups.Restore(context.WithoutCancel(r.Context()), r.PathValue("backupId")); err != nil {
		s.writeBackupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleDeleteBackup(w http.ResponseWriter, r *http.Request) {
	if err := s.backups.Trash(r.Context(), r.PathValue("backupId")); err != nil {
		s.writeBackupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleBackupRetention(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.servers.Get(r.Context(), id); err != nil {
		s.writeServerErr(w, err)
		return
	}
	if r.Method == http.MethodPut {
		var body struct {
			KeepCount          *int `json:"keep_count"`
			MaxAgeDays         *int `json:"max_age_days"`
			TrashRetentionDays *int `json:"trash_retention_days"`
		}
		if err := decodeJSON(w, r, &body); err != nil || body.KeepCount == nil || body.MaxAgeDays == nil || body.TrashRetentionDays == nil {
			writeError(w, http.StatusBadRequest, "invalid_request", "supply integer keep_count, max_age_days, and trash_retention_days")
			return
		}
		p := backups.Policy{KeepCount: *body.KeepCount, MaxAgeDays: *body.MaxAgeDays, TrashRetentionDays: *body.TrashRetentionDays}
		if err := s.backups.SavePolicy(r.Context(), id, p); err != nil {
			s.writeBackupErr(w, err)
			return
		}
	}
	preview, err := s.backups.PreviewRetention(r.Context(), id)
	if err != nil {
		s.writeBackupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, preview)
}

func (s *Server) handleBackupCleanup(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.servers.Get(r.Context(), id); err != nil {
		s.writeServerErr(w, err)
		return
	}
	result, err := s.backups.Cleanup(r.Context(), id, strings.HasSuffix(r.Pattern, "/trash"))
	if err != nil {
		s.writeBackupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) handleBackupRecover(w http.ResponseWriter, r *http.Request) {
	if err := s.backups.Recover(r.Context(), r.PathValue("backupId")); err != nil {
		s.writeBackupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleBackupProtect(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Protected *bool `json:"protected"`
	}
	if err := decodeJSON(w, r, &body); err != nil || body.Protected == nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "supply a protected boolean")
		return
	}
	if err := s.backups.Protect(r.Context(), r.PathValue("backupId"), *body.Protected); err != nil {
		s.writeBackupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleBackupPurge(w http.ResponseWriter, r *http.Request) {
	if err := s.backups.Purge(r.Context(), r.PathValue("backupId")); err != nil {
		s.writeBackupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleDownloadBackup(w http.ResponseWriter, r *http.Request) {
	backupID := r.PathValue("backupId")
	rc, size, name, err := s.backups.OpenBackup(r.Context(), backupID)
	if err != nil {
		s.writeBackupErr(w, err)
		return
	}
	defer rc.Close()

	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", attachment(name))
	if size > 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	}
	if _, err := io.Copy(w, rc); err != nil && s.logger != nil {
		s.logger.Printf("download backup failed id=%s err=%v", backupID, err)
	}
}

func (s *Server) handleBackupDestination(w http.ResponseWriter, r *http.Request) {
	if s.backups == nil {
		writeError(w, http.StatusServiceUnavailable, "backups_unavailable", "Backups are unavailable. Refresh to try again.")
		return
	}
	if r.Method == http.MethodPut {
		var body struct {
			Path *string `json:"path"`
		}
		if err := decodeJSON(w, r, &body); err != nil || body.Path == nil {
			writeError(w, http.StatusBadRequest, "invalid_request", "supply a path; an empty path selects the default folder")
			return
		}
		if err := s.backups.SetDestination(r.Context(), *body.Path); err != nil {
			s.writeBackupErr(w, err)
			return
		}
	}
	destination, err := s.backups.Destination(r.Context())
	if err != nil {
		s.writeBackupErr(w, err)
		return
	}
	drives, drivesError := s.listDrives(r.Context())
	writeJSON(w, http.StatusOK, struct {
		backups.Destination
		Drives      []storage.Drive `json:"drives"`
		DrivesError string          `json:"drives_error,omitempty"`
	}{destination, drives, drivesError})
}

// listDrives reports drive failures as text so they never hide other results.
func (s *Server) listDrives(ctx context.Context) ([]storage.Drive, string) {
	if s.backups == nil {
		return []storage.Drive{}, ""
	}
	drives, err := s.backups.Drives(ctx)
	if err != nil {
		if s.logger != nil {
			s.logger.Printf("list drives: %v", err)
		}
		return []storage.Drive{}, "Drive usage is unavailable. Refresh to try again."
	}
	return drives, ""
}

func (s *Server) writeBackupErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, backups.ErrNotFound):
		writeError(w, http.StatusNotFound, "not_found", "backup not found")
	case errors.Is(err, backups.ErrInvalidPolicy):
		writeError(w, http.StatusBadRequest, "invalid_retention", err.Error())
	case errors.Is(err, backups.ErrInvalidDestination):
		var access *backups.AccessError
		command := ""
		if errors.As(err, &access) {
			command = access.Command
		}
		writeErrorCommand(w, http.StatusBadRequest, "invalid_backup_destination", err.Error(), command)
	case errors.Is(err, backups.ErrDestinationUnavailable):
		writeError(w, http.StatusServiceUnavailable, "backup_destination_unavailable", err.Error())
	case errors.Is(err, backups.ErrBackupConflict):
		writeError(w, http.StatusConflict, "backup_conflict", err.Error())
	case errors.Is(err, backups.ErrInsufficientSpace):
		writeError(w, http.StatusInsufficientStorage, "insufficient_storage", err.Error())
	case errors.Is(err, backups.ErrNotConfigured):
		writeError(w, http.StatusServiceUnavailable, "backup_not_configured", "S3 backup storage is not configured")
	case errors.Is(err, servers.ErrLiveBackupUnavailable):
		writeError(w, http.StatusConflict, "live_backup_unavailable", err.Error())
	case errors.Is(err, servers.ErrWorldBusy), errors.Is(err, servers.ErrNBTBusy):
		writeError(w, http.StatusConflict, "server_busy", err.Error())
	case errors.Is(err, servers.ErrNotFound):
		writeError(w, http.StatusNotFound, "not_found", "server not found")
	default:
		writeError(w, http.StatusInternalServerError, "internal", err.Error())
	}
}
