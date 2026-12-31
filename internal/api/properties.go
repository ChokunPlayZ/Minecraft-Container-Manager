package api

import (
	"github.com/mcm-panel/mcm/internal/servers"
	"net/http"
	"strings"
)

// handleGetProperties returns the raw server.properties content for a server.
func (s *Server) handleGetProperties(w http.ResponseWriter, r *http.Request) {
	if _, err := s.servers.Get(r.Context(), r.PathValue("id")); err != nil {
		s.writeServerErr(w, err)
		return
	}
	props, err := s.servers.GetProperties(r.PathValue("id"))
	if err != nil {
		s.writeFileErr(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, props)
}

// handleSaveProperties writes the full server.properties content for a server.
// Like file saves, it accepts the revision the edit was based on.
func (s *Server) handleSaveProperties(w http.ResponseWriter, r *http.Request) {
	if _, err := s.servers.Get(r.Context(), r.PathValue("id")); err != nil {
		s.writeServerErr(w, err)
		return
	}
	var in struct {
		Content          string  `json:"content"`
		ExpectedRevision *string `json:"expected_revision"`
	}
	if err := decodeJSONLimit(w, r, &in, servers.MaxEditRequestBytes); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid JSON body")
		return
	}
	if strings.TrimSpace(in.Content) == "" {
		writeError(w, http.StatusBadRequest, "invalid_request", "server.properties cannot be empty")
		return
	}
	var expected []string
	if in.ExpectedRevision != nil {
		expected = append(expected, *in.ExpectedRevision)
	}
	props, err := s.servers.SaveProperties(r.PathValue("id"), in.Content, expected...)
	if err != nil {
		// Editing properties doesn't require permission to read files.
		mayRead := s.currentUser(r).Can("files.read", r.PathValue("id"))
		if !writeFileConflict(w, err, mayRead) {
			s.writeFileErr(w, r, err)
		}
		return
	}
	writeJSON(w, http.StatusOK, props)
}
