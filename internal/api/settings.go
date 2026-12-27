package api

import (
	"net/http"
	"strconv"

	"github.com/mcm-panel/mcm/internal/backups"
	"github.com/mcm-panel/mcm/internal/curseforge"
	"github.com/mcm-panel/mcm/internal/notifications"
	"github.com/mcm-panel/mcm/internal/servers"
)

func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	rows, err := s.db.DB.QueryContext(r.Context(), `SELECT key, value FROM settings`)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "could not read settings")
		return
	}
	defer rows.Close()

	settings := map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			writeError(w, http.StatusInternalServerError, "internal", "could not read settings")
			return
		}
		if k != notifications.SettingsKey && k != curseforge.SettingsKey {
			settings[k] = v
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"settings": settings})
}

func (s *Server) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Settings map[string]string `json:"settings"`
	}
	if err := decodeJSON(w, r, &body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	if _, ok := body.Settings[notifications.SettingsKey]; ok {
		writeError(w, http.StatusBadRequest, "invalid_request", "use the Discord notification settings endpoint")
		return
	}
	if _, ok := body.Settings[curseforge.SettingsKey]; ok {
		writeError(w, http.StatusBadRequest, "invalid_request", "use the CurseForge settings endpoint")
		return
	}
	if _, ok := body.Settings[servers.UpdateCheckerEnabledKey]; ok {
		writeError(w, http.StatusBadRequest, "invalid_request", "use the update checker settings endpoint")
		return
	}
	if _, ok := body.Settings[backups.DestinationKey]; ok {
		writeError(w, http.StatusBadRequest, "invalid_request", "use the backup destination settings endpoint")
		return
	}
	if value, ok := body.Settings["backup_storage_type"]; ok && value != "local" && value != "s3" {
		writeError(w, http.StatusBadRequest, "invalid_request", "backup storage must be local or s3")
		return
	}
	if value, ok := body.Settings["backup_retention"]; ok {
		keep, err := strconv.Atoi(value)
		if err != nil || keep < 0 || keep > 100000 {
			writeError(w, http.StatusBadRequest, "invalid_retention", "backup retention must be an integer from 0 to 100000")
			return
		}
	}
	tx, err := s.db.DB.BeginTx(r.Context(), nil)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "could not update settings")
		return
	}
	defer tx.Rollback()
	for k, v := range body.Settings {
		if _, err := tx.ExecContext(r.Context(),
			`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
			k, v); err != nil {
			writeError(w, http.StatusInternalServerError, "internal", "could not update settings")
			return
		}
	}
	if err := tx.Commit(); err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "could not update settings")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"settings": body.Settings})
}
