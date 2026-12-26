package servers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"github.com/mcm-panel/mcm/internal/storage"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

// ModType identifies the artifact directory a server uses.
type ModType string

const (
	// ModTypeNone is returned for server types that load no external mods.
	ModTypeNone    ModType = ""
	ModTypeMods    ModType = "mods"
	ModTypePlugins ModType = "plugins"
)

// ErrInvalidModName is returned when a mod/plugin filename is unsafe or lacks a
// valid .jar extension.
var ErrInvalidModName = errors.New("invalid mod/plugin filename")

// ErrModChannel is returned for a catalog replacement outside the installed channel.
var ErrModChannel = errors.New("the build is outside the installed release channel")

// ErrUnsupportedMods is returned when a server type has no mod/plugin directory.
var ErrUnsupportedMods = errors.New("server type does not support mods/plugins")

// Mod describes a single installed artifact file.
type Mod struct {
	Name             string `json:"name"`                   // display name without extension
	File             string `json:"file"`                   // on-disk filename (may carry .disabled)
	Enabled          bool   `json:"enabled"`                // whether file is enabled
	ModID            string `json:"mod_id,omitempty"`       // canonical mod/plugin id from jar manifest
	Title            string `json:"title,omitempty"`        // human friendly name from jar manifest
	Version          string `json:"version,omitempty"`      // version from jar manifest
	SHA1             string `json:"sha1,omitempty"`         // SHA1 file hash
	Description      string `json:"description,omitempty"`  // description from jar manifest
	ProjectID        string `json:"project_id,omitempty"`   // catalog project ID if known
	ProjectSlug      string `json:"project_slug,omitempty"` // catalog project slug if known
	ReleaseType      string `json:"release_type,omitempty"`
	CatalogVersionID string `json:"catalog_version_id,omitempty"`
	Provider         string `json:"provider,omitempty"` // catalog provider (e.g. "modrinth")
	IsClientOnly     bool   `json:"is_client_only,omitempty"`
	ClientOnlyReason string `json:"client_only_reason,omitempty"`
}

// ModDownloadMeta stores catalog metadata associated with an installed mod.
type ModDownloadMeta struct {
	Hashes           map[string]string `json:"hashes,omitempty"`
	ProjectID        string            `json:"project_id,omitempty"`
	ProjectSlug      string            `json:"project_slug,omitempty"`
	Provider         string            `json:"provider,omitempty"`
	ReleaseType      string            `json:"release_type,omitempty"`
	CatalogVersionID string            `json:"catalog_version_id,omitempty"`
	InstalledVersion string            `json:"installed_version,omitempty"`
	DownloadURL      string            `json:"download_url,omitempty"`
	SHA1             string            `json:"sha1,omitempty"`
	SHA256           string            `json:"sha256,omitempty"`
	SHA512           string            `json:"sha512,omitempty"`
}

func modsMetaFile(modsDir string) string {
	return filepath.Join(modsDir, ".mcm_mods_meta.json")
}

func readModsMeta(modsDir string) map[string]ModDownloadMeta {
	m, err := readModsMetaChecked(modsDir)
	if err != nil {
		return map[string]ModDownloadMeta{}
	}
	return m
}

var modMetadataMu sync.Mutex

func writeModMeta(modsDir, filename string, meta ModDownloadMeta, extraKeys ...string) error {
	if meta.ProjectID == "" && meta.ProjectSlug == "" && meta.Provider == "" {
		return nil
	}
	modMetadataMu.Lock()
	defer modMetadataMu.Unlock()
	m, err := readModsMetaChecked(modsDir)
	if err != nil {
		return err
	}
	m[filename] = meta
	m[modDisplayBase(filename)] = meta
	for _, key := range extraKeys {
		if key != "" {
			m[key] = meta
			m[strings.ToLower(key)] = meta
		}
	}
	return saveModsMeta(modsDir, m)
}
func readModsMetaChecked(dir string) (map[string]ModDownloadMeta, error) {
	root, name, err := openModParent(dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	f, err := storage.OpenRegular(root, name+"/.mcm_mods_meta.json")
	if os.IsNotExist(err) {
		return map[string]ModDownloadMeta{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var m map[string]ModDownloadMeta
	if err = json.NewDecoder(io.LimitReader(f, 8<<20)).Decode(&m); err != nil {
		return nil, err
	}
	if m == nil {
		m = map[string]ModDownloadMeta{}
	}
	return m, nil
}

// openModParent opens the server or staging root holding the mods or plugins
// directory dir. Server code can swap dir for a link, so reads go through the
// parent, which it cannot replace. A missing dir is reported as not existing.
func openModParent(dir string) (*os.Root, string, error) {
	root, err := os.OpenRoot(filepath.Dir(dir))
	if err != nil {
		return nil, "", err
	}
	name := filepath.Base(dir)
	if _, err = root.Lstat(name); err != nil {
		root.Close()
		return nil, "", err
	}
	return root, name, nil
}

// readModDir lists a mods or plugins directory without following a link or
// blocking on a FIFO put in its place.
func readModDir(dir string) ([]fs.DirEntry, error) {
	root, name, err := openModParent(dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	if err = storage.Check(root, name); err != nil {
		return nil, err
	}
	return fs.ReadDir(storage.DirFS(root), name)
}

func saveModsMeta(dir string, m map[string]ModDownloadMeta) error {
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	_, err = storage.Write(context.Background(), root, ".mcm_mods_meta.json", strings.NewReader(string(data)), 8<<20, 0644)
	return err
}
func deleteModMeta(modsDir, filename string) error {
	modMetadataMu.Lock()
	defer modMetadataMu.Unlock()
	m, err := readModsMetaChecked(modsDir)
	if err != nil {
		return err
	}
	delete(m, filename)
	delete(m, filename+".disabled")
	delete(m, modDisplayBase(filename))
	return saveModsMeta(modsDir, m)
}

func getModMeta(modsDir, filename string, modIDs ...string) (ModDownloadMeta, bool) {
	metaMap := readModsMeta(modsDir)
	if meta, ok := metaMap[filename]; ok && (meta.Provider != "" || meta.ProjectID != "" || meta.ProjectSlug != "") {
		return meta, true
	}
	if meta, ok := metaMap[strings.TrimSuffix(filename, ".disabled")]; ok && (meta.Provider != "" || meta.ProjectID != "" || meta.ProjectSlug != "") {
		return meta, true
	}
	if meta, ok := metaMap[modDisplayBase(filename)]; ok && (meta.Provider != "" || meta.ProjectID != "" || meta.ProjectSlug != "") {
		return meta, true
	}
	for _, id := range modIDs {
		if id == "" {
			continue
		}
		if meta, ok := metaMap[id]; ok && (meta.Provider != "" || meta.ProjectID != "" || meta.ProjectSlug != "") {
			return meta, true
		}
		if meta, ok := metaMap[strings.ToLower(id)]; ok && (meta.Provider != "" || meta.ProjectID != "" || meta.ProjectSlug != "") {
			return meta, true
		}
	}
	return ModDownloadMeta{}, false
}

// ModListResult is a listing of a server's mods or plugins.
type ModListResult struct {
	Type  string `json:"type"`
	Items []Mod  `json:"items"`
}

// modDirForType maps a server type to its artifact directory.
func modDirForType(serverType string) (ModType, error) {
	switch strings.ToLower(serverType) {
	case "paper", "spigot", "purpur", "pufferfish", "leaf", "folia", "waterfall", "velocity", "bungeecord", "limbo", "nanolimbo", "geysermc":
		return ModTypePlugins, nil
	case "fabric", "forge", "neoforge", "quilt", "sponge", "crucible", "ketting", "mohist", "youer", "custom":
		return ModTypeMods, nil
	case "vanilla":
		return ModTypeNone, ErrUnsupportedMods
	default:
		return ModTypeNone, ErrUnsupportedMods
	}
}

// validModFileName reports whether name is a safe artifact filename: a non-empty
// basename ending in .jar with no path separators or traversal segments.
func validModFileName(name string) bool {
	if name == "" || name == "." || name == ".." {
		return false
	}
	if filepath.Base(name) != name {
		return false
	}
	if strings.Contains(name, "/") || strings.Contains(name, "\\") {
		return false
	}
	return strings.HasSuffix(strings.ToLower(name), ".jar")
}

// modDisplayBase returns the display name of a file, stripping a trailing
// .disabled marker and .jar extension.
func modDisplayBase(file string) string {
	base := file
	if strings.HasSuffix(base, ".disabled") {
		base = strings.TrimSuffix(base, ".disabled")
	}
	base = strings.TrimSuffix(base, filepath.Ext(base))
	return base
}

func (s *Store) modsPath(id, serverType string) (string, ModType, error) {
	t, err := modDirForType(serverType)
	if err != nil {
		return "", ModTypeNone, err
	}
	root, err := s.openDataRoot(id)
	if err != nil {
		return "", ModTypeNone, err
	}
	defer root.Close()
	if err = storage.Check(root, string(t)); err != nil {
		return "", ModTypeNone, err
	}
	return filepath.Join(s.dataPath(id), string(t)), t, nil
}

// ListMods returns the mods or plugins installed for a server.
func (s *Store) ListMods(ctx context.Context, id string) (ModListResult, error) {
	srv, err := s.Get(ctx, id)
	if err != nil {
		return ModListResult{}, err
	}
	dir, t, err := s.modsPath(id, srv.ServerType)
	if err != nil {
		return ModListResult{}, err
	}
	entries, err := readModDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return ModListResult{Type: string(t), Items: []Mod{}}, nil
		}
		return ModListResult{}, err
	}
	byName := map[string]*Mod{}
	for _, e := range entries {
		if e.IsDir() || e.Type()&os.ModeType != 0 {
			continue
		}
		fname := e.Name()
		if !strings.HasSuffix(strings.ToLower(fname), ".jar") &&
			!strings.HasSuffix(strings.ToLower(fname), ".jar.disabled") {
			continue
		}
		base := modDisplayBase(fname)
		enabled := !strings.HasSuffix(fname, ".disabled")
		if m, ok := byName[base]; ok {
			// Prefer the enabled entry when both exist.
			if enabled {
				m.File = fname
				m.Enabled = true
			}
			continue
		}
		byName[base] = &Mod{Name: base, File: fname, Enabled: enabled}
	}
	root, err := s.openExistingDataRoot(id)
	if err != nil {
		return ModListResult{}, err
	}
	defer root.Close()
	items := make([]Mod, 0, len(byName))
	for _, m := range byName {
		if manifest, err := inspectRootedModJar(root, string(t)+"/"+m.File, filepath.Join(dir, m.File)); err == nil {
			m.ModID = manifest.ModID
			m.Title = manifest.Title
			m.Version = manifest.Version
			m.SHA1 = manifest.SHA1
			m.Description = manifest.Description
			m.IsClientOnly = manifest.IsClientOnly
			m.ClientOnlyReason = manifest.ClientOnlyReason
		}
		if meta, ok := getModMeta(dir, m.File, m.ModID); ok {
			m.ProjectID = meta.ProjectID
			m.ProjectSlug = meta.ProjectSlug
			m.Provider = meta.Provider
			m.ReleaseType = meta.ReleaseType
			m.CatalogVersionID = meta.CatalogVersionID
		}
		items = append(items, *m)
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Name < items[j].Name })
	return ModListResult{Type: string(t), Items: items}, nil
}

// GetMod returns a single installed mod by display name or filename.
func (s *Store) GetMod(ctx context.Context, id, name string) (Mod, error) {
	list, err := s.ListMods(ctx, id)
	if err != nil {
		return Mod{}, err
	}
	for _, m := range list.Items {
		if m.Name == name || m.File == name || modDisplayBase(m.File) == name || strings.TrimSuffix(m.File, ".disabled") == name {
			return m, nil
		}
	}
	return Mod{}, fmt.Errorf("mod not found: %s", name)
}

// UploadMod writes an uploaded artifact into the server's mod/plugin directory.
func (s *Store) UploadMod(ctx context.Context, id, filename string, r io.Reader, meta ...ModDownloadMeta) (Mod, error) {
	unlock := s.lockWorld(id, false)
	defer unlock()
	return s.uploadModLocked(ctx, id, filename, r, "", false, meta...)
}
func (s *Store) uploadModLocked(ctx context.Context, id, filename string, r io.Reader, oldName string, allowChannelSwitch bool, meta ...ModDownloadMeta) (Mod, error) {
	s.fileEditMu.Lock()
	defer s.fileEditMu.Unlock()

	if !validModFileName(filename) {
		return Mod{}, ErrInvalidModName
	}
	srv, err := s.Get(ctx, id)
	if err != nil {
		return Mod{}, err
	}
	kind, err := modDirForType(srv.ServerType)
	if err != nil {
		return Mod{}, err
	}
	root, err := s.openDataRoot(id)
	if err != nil {
		return Mod{}, err
	}
	defer root.Close()
	if err = storage.Check(root, string(kind)); err != nil {
		return Mod{}, err
	}
	stage := ".mcm-artifact-stage-" + uuid.NewString()
	if err = root.Mkdir(stage, 0700); err != nil {
		return Mod{}, err
	}
	defer root.RemoveAll(stage)
	stageRoot, err := root.OpenRoot(stage)
	if err != nil {
		return Mod{}, err
	}
	defer stageRoot.Close()
	var dMeta ModDownloadMeta
	if len(meta) > 0 {
		dMeta = meta[0]
	}
	if dMeta.ReleaseType != "" {
		dMeta.ReleaseType = modReleaseType(dMeta.ReleaseType)
	}
	dir := root.Name() + "/" + string(kind)
	enabled := true
	var previous string
	if oldName != "" {
		var found bool
		previous, found = resolveModDirEntry(dir, oldName)
		if !found {
			return Mod{}, ErrNotFound
		}
		enabled = !strings.HasSuffix(previous, ".disabled")
	} else if dMeta.ReleaseType != "" {
		previous, _ = resolveModDirEntry(dir, filename)
	}
	if !enabled {
		filename += ".disabled"
	}
	rel := string(kind) + "/" + filename
	if _, err = storage.Write(ctx, stageRoot, rel, r, maxDownloadBytes, 0644); err != nil {
		return Mod{}, err
	}
	// The server may be running and can reach the stage, so validate and
	// inspect one handle opened beneath it.
	staged, err := storage.OpenRegular(stageRoot, rel)
	if err != nil {
		return Mod{}, err
	}
	defer staged.Close()
	hashes := map[string]string{}
	for key, value := range dMeta.Hashes {
		hashes[key] = value
	}
	for key, value := range map[string]string{"sha1": dMeta.SHA1, "sha256": dMeta.SHA256, "sha512": dMeta.SHA512} {
		if value != "" {
			hashes[key] = value
		}
	}
	if err = validateArtifactFile(ctx, staged, hashes); err != nil {
		return Mod{}, err
	}
	manifest, err := inspectModJarFile(staged, filepath.Join(s.dataPath(id), stage, rel))
	if err != nil {
		return Mod{}, err
	}
	// Close before publication renames the file.
	if err = staged.Close(); err != nil {
		return Mod{}, err
	}
	modMetadataMu.Lock()
	defer modMetadataMu.Unlock()
	if err = root.MkdirAll(string(kind), 0755); err != nil {
		return Mod{}, err
	}
	m, err := readModsMetaChecked(dir)
	if err != nil {
		return Mod{}, err
	}
	if previous != "" {
		old, exists := m[previous]
		if !exists {
			old = m[strings.TrimSuffix(previous, ".disabled")]
		}
		if old.ReleaseType != "" && old.ReleaseType != dMeta.ReleaseType &&
			(dMeta.ReleaseType != "" || dMeta.Provider != "" || dMeta.ProjectID != "") &&
			(!allowChannelSwitch || !canSwitchModChannel(old.ReleaseType, dMeta.ReleaseType)) {
			return Mod{}, ErrModChannel
		}
		delete(m, previous)
		delete(m, strings.TrimSuffix(previous, ".disabled"))
		delete(m, modDisplayBase(previous))
		if dMeta.Provider == "" && dMeta.ProjectID == "" {
			dMeta.Provider, dMeta.ProjectID, dMeta.ProjectSlug = old.Provider, old.ProjectID, old.ProjectSlug
		}
	}
	if dMeta.Provider == "" && dMeta.ProjectID == "" {
		for _, key := range []string{filename, modDisplayBase(filename), manifest.ModID, strings.ToLower(manifest.ModID)} {
			if existing, ok := m[key]; ok && (existing.Provider != "" || existing.ProjectID != "") {
				dMeta.Provider, dMeta.ProjectID, dMeta.ProjectSlug = existing.Provider, existing.ProjectID, existing.ProjectSlug
				break
			}
		}
	}
	m[filename] = dMeta
	m[modDisplayBase(filename)] = dMeta
	if manifest.ModID != "" {
		m[manifest.ModID] = dMeta
	}
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return Mod{}, err
	}
	if _, err = storage.Write(ctx, stageRoot, string(kind)+"/.mcm_mods_meta.json", strings.NewReader(string(data)), 8<<20, 0644); err != nil {
		return Mod{}, err
	}
	alternate := rel + ".disabled"
	if !enabled {
		alternate = strings.TrimSuffix(rel, ".disabled")
	}
	obsolete := []string{alternate}
	if previous != "" && previous != filename {
		obsolete = append(obsolete, string(kind)+"/"+previous)
	}
	undo, finish, err := storage.PublishTree(root, stage, obsolete)
	if err != nil {
		return Mod{}, err
	}
	_ = undo // Publication already rolls back on any failed write.
	if err = finish(); err != nil {
		return Mod{}, err
	}
	s.InvalidateModUpdatesCache(id)
	return Mod{Name: modDisplayBase(filename), File: filename, Enabled: enabled, ModID: manifest.ModID, Title: manifest.Title, Version: manifest.Version, SHA1: manifest.SHA1, Description: manifest.Description, ProjectID: dMeta.ProjectID, ProjectSlug: dMeta.ProjectSlug, Provider: dMeta.Provider, ReleaseType: dMeta.ReleaseType, CatalogVersionID: dMeta.CatalogVersionID, IsClientOnly: manifest.IsClientOnly, ClientOnlyReason: manifest.ClientOnlyReason}, nil
}

// SetModEnabled enables or disables a mod/plugin by renaming the underlying file
// between foo.jar and foo.jar.disabled.
func (s *Store) SetModEnabled(ctx context.Context, id, name string, enabled bool) (Mod, error) {
	unlock := s.lockWorld(id, false)
	defer unlock()
	s.fileEditMu.Lock()
	defer s.fileEditMu.Unlock()

	srv, err := s.Get(ctx, id)
	if err != nil {
		return Mod{}, err
	}
	dir, _, err := s.modsPath(id, srv.ServerType)
	if err != nil {
		return Mod{}, err
	}
	base, ok := resolveModDirEntry(dir, name)
	if !ok {
		return Mod{}, fmt.Errorf("mod not found: %s", name)
	}
	if enabled == !strings.HasSuffix(base, ".disabled") {
		// Nothing to change.
		manifest, _ := s.inspectLiveModJar(id, filepath.Join(dir, base))
		m := Mod{
			Name:        modDisplayBase(base),
			File:        base,
			Enabled:     enabled,
			ModID:       manifest.ModID,
			Title:       manifest.Title,
			Version:     manifest.Version,
			SHA1:        manifest.SHA1,
			Description: manifest.Description,
		}
		if meta, ok := getModMeta(dir, base, manifest.ModID); ok {
			m.ProjectID = meta.ProjectID
			m.ProjectSlug = meta.ProjectSlug
			m.Provider = meta.Provider
			m.ReleaseType = meta.ReleaseType
			m.CatalogVersionID = meta.CatalogVersionID
		}
		return m, nil
	}
	var target string
	if enabled {
		target = strings.TrimSuffix(base, ".disabled")
	} else {
		target = base + ".disabled"
	}
	root, err := s.openDataRoot(id)
	if err != nil {
		return Mod{}, err
	}
	defer root.Close()
	oldRel := storage.Relative(root, filepath.Join(dir, base))
	newRel := storage.Relative(root, filepath.Join(dir, target))
	if err = storage.Check(root, oldRel); err != nil {
		return Mod{}, err
	}
	if err = storage.Check(root, newRel); err != nil {
		return Mod{}, err
	}
	if err := root.Rename(oldRel, newRel); err != nil {
		return Mod{}, err
	}
	manifest, _ := inspectRootedModJar(root, newRel, filepath.Join(dir, target))
	m := Mod{
		Name:             modDisplayBase(target),
		File:             target,
		Enabled:          enabled,
		ModID:            manifest.ModID,
		Title:            manifest.Title,
		Version:          manifest.Version,
		SHA1:             manifest.SHA1,
		Description:      manifest.Description,
		IsClientOnly:     manifest.IsClientOnly,
		ClientOnlyReason: manifest.ClientOnlyReason,
	}
	if meta, ok := getModMeta(dir, target, manifest.ModID); ok {
		m.ProjectID = meta.ProjectID
		m.ProjectSlug = meta.ProjectSlug
		m.Provider = meta.Provider
		m.ReleaseType = meta.ReleaseType
		m.CatalogVersionID = meta.CatalogVersionID
	}
	s.InvalidateModUpdatesCache(id)
	return m, nil
}

// DeleteMod removes an installed mod/plugin file.
func (s *Store) DeleteMod(ctx context.Context, id, name string) error {
	unlock := s.lockWorld(id, false)
	defer unlock()
	s.fileEditMu.Lock()
	defer s.fileEditMu.Unlock()

	srv, err := s.Get(ctx, id)
	if err != nil {
		return err
	}
	dir, _, err := s.modsPath(id, srv.ServerType)
	if err != nil {
		return err
	}
	base, ok := resolveModDirEntry(dir, name)
	if !ok {
		return fmt.Errorf("mod not found: %s", name)
	}
	root, err := s.openDataRoot(id)
	if err != nil {
		return err
	}
	defer root.Close()
	rel := storage.Relative(root, filepath.Join(dir, base))
	if err = storage.Check(root, rel); err != nil {
		return err
	}
	err = root.Remove(rel)
	if err == nil {
		err = deleteModMeta(dir, base)
	}
	if err == nil {
		s.InvalidateModUpdatesCache(id)
	}
	return err
}

// inspectLiveModJar inspects the jar at filePath inside a server's directory.
func (s *Store) inspectLiveModJar(id, filePath string) (ModManifest, error) {
	root, err := s.openExistingDataRoot(id)
	if err != nil {
		return ModManifest{}, err
	}
	defer root.Close()
	return inspectRootedModJar(root, storage.Relative(root, filePath), filePath)
}

// resolveModDirEntry finds an on-disk file whose display name matches name,
// returning the (possibly .disabled) filename. It only matches files that would
// be listed by ListMods.
func resolveModDirEntry(dir, name string) (string, bool) {
	entries, err := readModDir(dir)
	if err != nil {
		return "", false
	}
	for _, e := range entries {
		if e.IsDir() || e.Type()&os.ModeType != 0 {
			continue
		}
		fname := e.Name()
		if !strings.HasSuffix(strings.ToLower(fname), ".jar") &&
			!strings.HasSuffix(strings.ToLower(fname), ".jar.disabled") {
			continue
		}
		if fname == name || modDisplayBase(fname) == name || strings.TrimSuffix(fname, ".disabled") == name {
			return fname, true
		}
	}
	return "", false
}

// DownloadMod fetches an artifact file from a remote URL (e.g. Modrinth CDN) and saves it
// into the server's mod/plugin directory.
func (s *Store) DownloadMod(ctx context.Context, id, filename, downloadURL string, meta ...ModDownloadMeta) (Mod, error) {
	return s.ReplaceModFromURL(ctx, id, filename, downloadURL, "", false, meta...)
}

// ReplaceModFromURL publishes a catalog build and its metadata together with
// removal of the previous jar. A disabled jar stays disabled after replacement.
func (s *Store) ReplaceModFromURL(ctx context.Context, id, filename, downloadURL, oldName string, allowChannelSwitch bool, meta ...ModDownloadMeta) (Mod, error) {
	unlock := s.lockWorld(id, false)
	defer unlock()
	srv, err := s.Get(ctx, id)
	if err != nil {
		return Mod{}, err
	}
	if _, err = modDirForType(srv.ServerType); err != nil {
		return Mod{}, err
	}
	if !validModFileName(filename) {
		return Mod{}, ErrInvalidModName
	}
	u, err := url.Parse(downloadURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return Mod{}, ErrInvalidPath
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, downloadURL, nil)
	if err != nil {
		return Mod{}, err
	}
	req.Header.Set("User-Agent", "mcm-panel/1.0")
	client := s.getProxy().DownloadClient()
	if u.Scheme == "https" && u.Host == "api.spiget.org" && spigetVersionDownloadPath.MatchString(u.Path) {
		// Spiget hands off version-specific downloads to SpigotMC. The
		// catalog client keeps redirects disabled for credentialed requests.
		client.CheckRedirect = func(next *http.Request, via []*http.Request) error {
			if len(via) >= 10 || next.URL.Scheme != "https" {
				return http.ErrUseLastResponse
			}
			switch next.URL.Host {
			case "spigotmc.org", "www.spigotmc.org", "static.spigotmc.org", "cdn.spiget.org":
				return nil
			default:
				return http.ErrUseLastResponse
			}
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		return Mod{}, downloadError(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Mod{}, fmt.Errorf("%w: status %d", ErrDownloadFailed, resp.StatusCode)
	}
	return s.uploadModLocked(ctx, id, filename, resp.Body, oldName, allowChannelSwitch, meta...)
}

// SanitizeClientMods inspects all enabled jar files in a server's mods directory
// and renames any identified as client-only to .jar.disabled. A jar whose
// .disabled name is already taken is left enabled.
// Returns a slice of the modified filenames.
func (s *Store) SanitizeClientMods(ctx context.Context, serverID string) ([]string, error) {
	unlock := s.lockWorld(serverID, false)
	defer unlock()
	s.fileEditMu.Lock()
	defer s.fileEditMu.Unlock()

	if _, err := s.Get(ctx, serverID); err != nil {
		return nil, err
	}
	root, err := s.openDataRoot(serverID)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	// The container can write here, so refuse a mods directory that is a link.
	if err = storage.Check(root, "mods"); errors.Is(err, storage.ErrUnsafe) {
		return nil, ErrInvalidPath
	} else if err != nil {
		return nil, err
	}
	entries, err := fs.ReadDir(storage.DirFS(root), "mods")
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}

	var quarantined []string
	defer func() {
		if len(quarantined) > 0 {
			s.InvalidateModUpdatesCache(serverID)
		}
	}()
	for _, entry := range entries {
		fname := entry.Name()
		if !entry.Type().IsRegular() || !strings.HasSuffix(strings.ToLower(fname), ".jar") {
			continue
		}
		rel := "mods/" + fname
		manifest, err := inspectRootedModJar(root, rel, filepath.Join(s.dataPath(serverID), "mods", fname))
		if err != nil || !manifest.IsClientOnly {
			continue
		}
		if _, err = root.Lstat(rel + ".disabled"); err == nil {
			log.Printf("[servers] client-only mod %q of server %s stays enabled: %q already exists", fname, serverID, fname+".disabled")
			continue
		} else if !os.IsNotExist(err) {
			return quarantined, err
		}
		if err = root.Rename(rel, rel+".disabled"); err != nil {
			return quarantined, err
		}
		quarantined = append(quarantined, fname)
	}
	return quarantined, nil
}
