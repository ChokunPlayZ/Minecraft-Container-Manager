package api

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/mcm-panel/mcm/internal/outbound"
	"github.com/mcm-panel/mcm/internal/servers"
	"github.com/mcm-panel/mcm/internal/storage"
)

// handleGetInstalledModpack returns the currently installed modpack on the server.
func (s *Server) handleGetInstalledModpack(w http.ResponseWriter, r *http.Request) {
	serverID := r.PathValue("id")
	modpack, err := s.servers.GetInstalledModpack(r.Context(), serverID)
	if err != nil {
		if errors.Is(err, servers.ErrModpackNotFound) {
			writeJSON(w, http.StatusOK, map[string]any{
				"installed": false,
				"modpack":   nil,
			})
			return
		}
		s.writeServerErr(w, err)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"installed": true,
		"modpack":   modpack,
	})
}

// handleInspectModpack inspects an uploaded archive or remote URL.
func (s *Server) handleInspectModpack(w http.ResponseWriter, r *http.Request) {
	contentType := r.Header.Get("Content-Type")

	// 1. Multipart form file upload
	if strings.HasPrefix(contentType, "multipart/form-data") {
		r.Body = http.MaxBytesReader(w, r.Body, storage.MaxUploadBytes+(1<<20))
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			writeError(w, http.StatusBadRequest, "invalid_request", "failed to parse upload")
			return
		}
		file, header, err := r.FormFile("file")
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid_request", "missing file in form")
			return
		}
		defer file.Close()

		tmpFile, err := os.CreateTemp("", "mcm_inspect_*.zip")
		if err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "failed to create temp file")
			return
		}
		defer func() {
			tmpFile.Close()
			_ = os.Remove(tmpFile.Name())
		}()

		if _, err := storage.Copy(r.Context(), tmpFile, file, storage.MaxUploadBytes); err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "failed to save temp file")
			return
		}

		manifest, err := s.servers.InspectModpackFile(tmpFile.Name())
		if err != nil {
			if errors.Is(err, servers.ErrInvalidModpack) || errors.Is(err, servers.ErrInvalidArchive) {
				writeError(w, http.StatusBadRequest, "invalid_modpack", err.Error())
				return
			}
			writeError(w, http.StatusInternalServerError, "internal_error", err.Error())
			return
		}
		if manifest.Name == "Modpack" && header.Filename != "" {
			manifest.Name = strings.TrimSuffix(header.Filename, filepath.Ext(header.Filename))
		}

		writeJSON(w, http.StatusOK, manifest)
		return
	}

	// 2. JSON request with remote URL
	var in struct {
		URL string `json:"url"`
	}
	if err := decodeJSON(w, r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid request body")
		return
	}
	if in.URL == "" {
		writeError(w, http.StatusBadRequest, "invalid_request", "url is required")
		return
	}

	tmpFile, err := downloadURLToTemp(r.Context(), s.proxy.DownloadClient(), in.URL)
	if err != nil {
		status, code, message := s.modpackDownloadErr(err)
		writeError(w, status, code, "failed to fetch modpack: "+message)
		return
	}
	defer func() {
		_ = os.Remove(tmpFile)
	}()

	manifest, err := s.servers.InspectModpackFile(tmpFile)
	if err != nil {
		if errors.Is(err, servers.ErrInvalidModpack) || errors.Is(err, servers.ErrInvalidArchive) {
			writeError(w, http.StatusBadRequest, "invalid_modpack", err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "internal_error", err.Error())
		return
	}

	writeJSON(w, http.StatusOK, manifest)
}

// handleInstallModpack installs a modpack from multipart file or remote URL.
func (s *Server) handleInstallModpack(w http.ResponseWriter, r *http.Request) {
	serverID := r.PathValue("id")
	contentType := r.Header.Get("Content-Type")

	// 1. Multipart Form Upload
	if strings.HasPrefix(contentType, "multipart/form-data") {
		r.Body = http.MaxBytesReader(w, r.Body, storage.MaxUploadBytes+(1<<20))
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			writeError(w, http.StatusBadRequest, "invalid_request", "could not parse modpack upload")
			return
		}
		file, _, err := r.FormFile("file")
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid_request", "missing file parameter")
			return
		}
		defer file.Close()

		tmpFile, err := os.CreateTemp("", "mcm_modpack_upload_*.zip")
		if err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "failed to create temp file")
			return
		}
		tmpPath := tmpFile.Name()
		defer func() {
			tmpFile.Close()
			_ = os.Remove(tmpPath)
		}()

		if _, err := storage.Copy(r.Context(), tmpFile, file, storage.MaxUploadBytes); err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "failed to write modpack archive")
			return
		}
		_ = tmpFile.Close()

		autoConfig := true
		if acVal := r.FormValue("auto_configure_server"); acVal != "" {
			if parsed, err := strconv.ParseBool(acVal); err == nil {
				autoConfig = parsed
			}
		}

		createdWithModpack := false
		if cwmVal := r.FormValue("created_with_modpack"); cwmVal != "" {
			if parsed, err := strconv.ParseBool(cwmVal); err == nil {
				createdWithModpack = parsed
			}
		}

		opts := servers.InstallModpackOpts{
			Source:              "upload",
			AutoConfigureServer: autoConfig,
			CreatedWithModpack:  createdWithModpack,
		}

		installed, err := s.servers.InstallModpack(r.Context(), serverID, tmpPath, opts)
		if err != nil {
			if errors.Is(err, servers.ErrModpackLocked) {
				writeError(w, http.StatusForbidden, "modpack_locked", err.Error())
				return
			}
			if errors.Is(err, servers.ErrInvalidModpack) || errors.Is(err, servers.ErrInvalidArchive) {
				writeError(w, http.StatusBadRequest, "invalid_modpack", err.Error())
				return
			}
			if errors.Is(err, outbound.ErrBlockedAddress) {
				writeError(w, http.StatusBadRequest, "blocked_address", "the modpack lists a blocked download: "+outbound.ErrBlockedAddress.Error())
				return
			}
			s.writeServerErr(w, err)
			return
		}

		writeJSON(w, http.StatusOK, installed)
		return
	}

	// 2. JSON body (URL or Catalog source)
	var in struct {
		URL                 string `json:"url"`
		Source              string `json:"source"`
		ProjectID           string `json:"project_id"`
		ProjectSlug         string `json:"project_slug"`
		VersionID           string `json:"version_id"`
		AutoConfigureServer bool   `json:"auto_configure_server"`
		CreatedWithModpack  bool   `json:"created_with_modpack"`
	}
	if err := decodeJSON(w, r, &in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	if in.URL == "" {
		writeError(w, http.StatusBadRequest, "invalid_request", "url is required")
		return
	}

	onDlProgress := func(written, total int64) {
		pct := 0
		if total > 0 {
			pct = int(float64(written) / float64(total) * 25.0)
		}
		s.servers.SetTaskProgress(serverID, servers.TaskProgress{
			Operation:  "modpack_install",
			Stage:      "downloading_archive",
			StageTitle: "Downloading Modpack Archive",
			StageIndex: 1,
			StageTotal: 4,
			Percent:    pct,
			Message:    "Downloading modpack archive...",
			BytesDone:  written,
			BytesTotal: total,
		})
	}

	tmpPath, err := downloadURLToTempWithProgress(r.Context(), s.proxy.DownloadClient(), in.URL, onDlProgress)
	if err != nil {
		status, code, message := s.modpackDownloadErr(err)
		s.servers.SetTaskProgress(serverID, servers.TaskProgress{
			Operation:  "modpack_install",
			Stage:      "failed",
			StageTitle: "Download Failed",
			StageIndex: 1,
			StageTotal: 4,
			Error:      message,
			Message:    message,
		})
		writeError(w, status, code, "failed to download modpack archive: "+message)
		return
	}
	defer func() {
		_ = os.Remove(tmpPath)
	}()

	source := in.Source
	if source == "" {
		source = "url"
	}

	opts := servers.InstallModpackOpts{
		Source:              source,
		URL:                 in.URL,
		ProjectID:           in.ProjectID,
		ProjectSlug:         in.ProjectSlug,
		VersionID:           in.VersionID,
		AutoConfigureServer: in.AutoConfigureServer,
		CreatedWithModpack:  in.CreatedWithModpack,
	}

	installed, err := s.servers.InstallModpack(r.Context(), serverID, tmpPath, opts)
	if err != nil {
		if errors.Is(err, servers.ErrModpackLocked) {
			writeError(w, http.StatusForbidden, "modpack_locked", err.Error())
			return
		}
		if errors.Is(err, servers.ErrInvalidModpack) || errors.Is(err, servers.ErrInvalidArchive) {
			writeError(w, http.StatusBadRequest, "invalid_modpack", err.Error())
			return
		}
		if errors.Is(err, outbound.ErrBlockedAddress) {
			writeError(w, http.StatusBadRequest, "blocked_address", "the modpack lists a blocked download: "+outbound.ErrBlockedAddress.Error())
			return
		}
		s.writeServerErr(w, err)
		return
	}

	writeJSON(w, http.StatusOK, installed)
}

// handleUninstallModpack uninstalls the current modpack and removes its tracked files.
func (s *Server) handleUninstallModpack(w http.ResponseWriter, r *http.Request) {
	serverID := r.PathValue("id")
	if err := s.servers.UninstallModpack(r.Context(), serverID); err != nil {
		if errors.Is(err, servers.ErrModpackLocked) {
			writeError(w, http.StatusForbidden, "modpack_locked", "servers created with a modpack cannot have their modpack removed")
			return
		}
		if errors.Is(err, servers.ErrModpackNotFound) {
			writeError(w, http.StatusNotFound, "modpack_not_found", "no modpack installed")
			return
		}
		s.writeServerErr(w, err)
		return
	}

	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type progressWriter struct {
	total      int64
	written    int64
	onProgress func(written, total int64)
	lastUpdate time.Time
}

func (pw *progressWriter) Write(p []byte) (int, error) {
	n := len(p)
	pw.written += int64(n)
	now := time.Now()
	if pw.onProgress != nil && (now.Sub(pw.lastUpdate) >= 100*time.Millisecond || (pw.total > 0 && pw.written >= pw.total)) {
		pw.lastUpdate = now
		pw.onProgress(pw.written, pw.total)
	}
	return n, nil
}

var errModpackUnreachable = errors.New("couldn't download from that URL")

type modpackStatusError struct{ status int }

func (e *modpackStatusError) Error() string { return fmt.Sprintf("status %d", e.status) }

// modpackDownloadErr logs a failed archive download and maps it to a response.
// Transport errors stay in the log: they would let a caller probe the network.
func (s *Server) modpackDownloadErr(err error) (int, string, string) {
	if s.logger != nil {
		s.logger.Printf("modpack download failed: %v", err)
	}
	var statusErr *modpackStatusError
	switch {
	case errors.Is(err, outbound.ErrBlockedAddress):
		return http.StatusBadRequest, "blocked_address", outbound.ErrBlockedAddress.Error()
	case errors.As(err, &statusErr):
		return http.StatusBadGateway, "download_failed", statusErr.Error()
	}
	return http.StatusBadGateway, "download_failed", errModpackUnreachable.Error()
}

func downloadURLToTemp(ctx context.Context, client *http.Client, rawURL string) (string, error) {
	return downloadURLToTempWithProgress(ctx, client, rawURL, nil)
}

func downloadURLToTempWithProgress(ctx context.Context, client *http.Client, rawURL string, onProgress func(written, total int64)) (string, error) {
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return "", errors.New("invalid URL")
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "mcm-panel/1.0 (https://github.com/mcm-panel/mcm)")

	client.Timeout = 120 * time.Second
	client.CheckRedirect = nil
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("%w: %w", errModpackUnreachable, outbound.Detail(err))
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", &modpackStatusError{resp.StatusCode}
	}

	tmpFile, err := os.CreateTemp("", "mcm_modpack_dl_*.zip")
	if err != nil {
		return "", err
	}
	defer tmpFile.Close()

	var writer io.Writer = tmpFile
	if onProgress != nil {
		onProgress(0, resp.ContentLength)
		pw := &progressWriter{
			total:      resp.ContentLength,
			onProgress: onProgress,
		}
		writer = io.MultiWriter(tmpFile, pw)
	}

	if _, err := storage.Copy(ctx, writer, resp.Body, storage.MaxUploadBytes); err != nil {
		_ = os.Remove(tmpFile.Name())
		return "", err
	}

	return tmpFile.Name(), nil
}
