package servers

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/mcm-panel/mcm/internal/storage"
)

const serverPropertiesFile = "server.properties"

// readContainedFile reads a regular file beneath a server root. Code in the
// container controls that directory, so the open never blocks on a FIFO or
// follows a link out of it, and the read is bounded.
func readContainedFile(root *os.Root, name string, limit int64) ([]byte, error) {
	f, err := storage.OpenContainedRegular(root, name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, ErrReadTooLarge
	}
	return data, nil
}

// readProps parses a server's server.properties into a map. Lines that start
// with # are comments and are ignored.
func readProps(root *os.Root) (map[string]string, error) {
	data, err := readContainedFile(root, serverPropertiesFile, maxEditBytes)
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		eq := strings.Index(line, "=")
		if eq <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:eq])
		val := strings.TrimSpace(line[eq+1:])
		out[key] = val
	}
	return out, nil
}

// rconConfig holds the RCON settings read from a server's server.properties.
type rconConfig struct {
	Enabled  bool
	Password string
	Port     int
}

// readRCONConfig reads RCON settings from the server's data directory. If the
// file is missing or RCON is disabled, Enabled is false.
func (s *Store) readRCONConfig(id string) (rconConfig, error) {
	cfg := rconConfig{Enabled: false}
	root, err := s.openExistingDataRoot(id)
	if err != nil {
		return cfg, err
	}
	defer root.Close()
	props, err := readProps(root)
	if err != nil {
		return cfg, err
	}
	if v, ok := props["enable-rcon"]; ok && strings.EqualFold(strings.TrimSpace(v), "true") {
		cfg.Enabled = true
	}
	cfg.Password = props["rcon.password"]
	if v, ok := props["rcon.port"]; ok {
		if p, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && p > 0 {
			cfg.Port = p
		}
	}
	return cfg, nil
}

// ServerProperties is the result of reading a server's configuration file
// (server.properties, velocity.toml, or config.yml).
// Content holds the raw file text (preserving comments and formatting) and
// Exists reports whether the file is present on disk yet.
type ServerProperties struct {
	Content    string `json:"content"`
	Exists     bool   `json:"exists"`
	FileName   string `json:"file_name"`
	ServerType string `json:"server_type"`
	// Revision identifies the content, like FileContent.Revision. It is empty
	// when the file does not exist.
	Revision string `json:"revision"`
}

// ConfigFileNameFor returns the configuration filename for a server type.
func ConfigFileNameFor(serverType string) string {
	switch strings.ToLower(serverType) {
	case "velocity":
		return "velocity.toml"
	case "waterfall", "bungeecord":
		return "config.yml"
	default:
		return "server.properties"
	}
}

// propertiesPath returns the on-disk path of a server's configuration file,
// along with the file basename and server type.
func (s *Store) propertiesPath(id string) (string, string, string) {
	var srvType string
	if s.db != nil {
		_ = s.db.QueryRow(`SELECT server_type FROM servers WHERE id = ?`, id).Scan(&srvType)
	}
	fileName := ConfigFileNameFor(srvType)
	return filepath.Join(s.dataPath(id), fileName), fileName, srvType
}

// GetProperties returns the raw configuration content for a server. If the
// file has not been generated yet (a stopped or never-started server), Exists
// is false and Content is empty so the UI can still render an editor.
func (s *Store) GetProperties(id string) (ServerProperties, error) {
	_, fileName, srvType := s.propertiesPath(id)
	file, err := s.ReadFileSnapshot(id, fileName)
	if err != nil {
		if os.IsNotExist(err) || errors.Is(err, ErrPathNotFound) {
			return ServerProperties{Content: "", Exists: false, FileName: fileName, ServerType: srvType}, nil
		}
		return ServerProperties{FileName: fileName, ServerType: srvType}, err
	}
	return ServerProperties{Content: file.Content, Exists: true, FileName: fileName, ServerType: srvType, Revision: file.Revision}, nil
}

// SaveProperties writes the full configuration content for a server,
// creating the data directory and file if they do not exist yet. Given an
// expected revision, it refuses to replace anything else.
func (s *Store) SaveProperties(id, content string, expectedRevision ...string) (ServerProperties, error) {
	_, fileName, srvType := s.propertiesPath(id)
	entry, err := s.WriteFileContent(id, fileName, content, expectedRevision...)
	if err != nil {
		return ServerProperties{}, err
	}
	return ServerProperties{Content: content, Exists: true, FileName: fileName, ServerType: srvType, Revision: entry.Revision}, nil
}
