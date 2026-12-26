package servers

import (
	"archive/zip"
	"bufio"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/mcm-panel/mcm/internal/storage"
)

// ModManifest contains metadata extracted from a mod or plugin .jar archive.
type ModManifest struct {
	ModID            string `json:"mod_id,omitempty"`
	Title            string `json:"title,omitempty"`
	Version          string `json:"version,omitempty"`
	SHA1             string `json:"sha1,omitempty"`
	Description      string `json:"description,omitempty"`
	IsClientOnly     bool   `json:"is_client_only,omitempty"`
	ClientOnlyReason string `json:"client_only_reason,omitempty"`
}

type manifestCacheEntry struct {
	modTime  time.Time
	size     int64
	manifest ModManifest
	cachedAt time.Time
}

var (
	manifestCache   = make(map[string]manifestCacheEntry)
	manifestCacheMu sync.RWMutex
)

// inspectModJar reads a jar archive and returns its SHA1 and manifest metadata.
// Results are cached based on file path, modification time, and size.
// It opens by host path, so it is only for jars no container can touch.
func inspectModJar(filePath string) (ModManifest, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return ModManifest{}, err
	}
	defer f.Close()
	return inspectModJarFile(f, filePath)
}

// inspectRootedModJar inspects a jar that server code can replace, opening it
// beneath root. filePath is its host path, which keys the cache.
func inspectRootedModJar(root *os.Root, name, filePath string) (ModManifest, error) {
	f, err := storage.OpenRegular(root, name)
	if err != nil {
		return ModManifest{}, err
	}
	defer f.Close()
	return inspectModJarFile(f, filePath)
}

// inspectModJarFile inspects an opened jar, so that its metadata, hash and
// contents all come from the same file.
func inspectModJarFile(f *os.File, filePath string) (ModManifest, error) {
	fi, err := f.Stat()
	if err != nil {
		return ModManifest{}, err
	}

	manifestCacheMu.RLock()
	if cached, ok := manifestCache[filePath]; ok {
		if cached.modTime.Equal(fi.ModTime()) && cached.size == fi.Size() && time.Since(cached.cachedAt) < 5*time.Minute {
			manifestCacheMu.RUnlock()
			return cached.manifest, nil
		}
	}
	manifestCacheMu.RUnlock()

	manifest, err := readModJarManifest(f, fi.Size(), filePath)
	if err != nil {
		return ModManifest{}, err
	}

	manifestCacheMu.Lock()
	for key, entry := range manifestCache {
		if time.Since(entry.cachedAt) > 5*time.Minute {
			delete(manifestCache, key)
		}
	}
	if len(manifestCache) >= 1024 {
		for key := range manifestCache {
			delete(manifestCache, key)
			break
		}
	}
	manifestCache[filePath] = manifestCacheEntry{
		cachedAt: time.Now(),
		modTime:  fi.ModTime(),
		size:     fi.Size(),
		manifest: manifest,
	}
	manifestCacheMu.Unlock()

	return manifest, nil
}

func readModJarManifest(f io.ReaderAt, size int64, filePath string) (ModManifest, error) {
	manifest := ModManifest{}

	// Compute SHA1
	h := sha1.New()
	if _, err := io.Copy(h, io.NewSectionReader(f, 0, size)); err == nil {
		manifest.SHA1 = hex.EncodeToString(h.Sum(nil))
	}

	// Open as zip archive
	zr, err := zip.NewReader(f, size)
	if err != nil {
		return manifest, err
	}

	// 1. Fabric mod
	if zf := findZipFile(zr, "fabric.mod.json"); zf != nil {
		if rc, err := zf.Open(); err == nil {
			var fab struct {
				ID          string `json:"id"`
				Name        string `json:"name"`
				Version     string `json:"version"`
				Description string `json:"description"`
				Environment string `json:"environment"`
			}
			dec := json.NewDecoder(io.LimitReader(rc, 256*1024))
			if err := dec.Decode(&fab); err == nil {
				manifest.ModID = strings.TrimSpace(fab.ID)
				manifest.Title = strings.TrimSpace(fab.Name)
				manifest.Version = strings.TrimSpace(fab.Version)
				manifest.Description = strings.TrimSpace(fab.Description)
				if strings.EqualFold(fab.Environment, "client") {
					manifest.IsClientOnly = true
					manifest.ClientOnlyReason = "Fabric mod declared environment: client"
				}
			}
			rc.Close()
			if manifest.ModID != "" {
				finalizeManifest(&manifest, filePath)
				return manifest, nil
			}
		}
	}

	// 2. Quilt mod
	if zf := findZipFile(zr, "quilt.mod.json"); zf != nil {
		if rc, err := zf.Open(); err == nil {
			var q struct {
				QuiltLoader struct {
					ID          string `json:"id"`
					Environment string `json:"environment"`
					Metadata    struct {
						Name        string `json:"name"`
						Version     string `json:"version"`
						Description string `json:"description"`
					} `json:"metadata"`
				} `json:"quilt_loader"`
			}
			dec := json.NewDecoder(io.LimitReader(rc, 256*1024))
			if err := dec.Decode(&q); err == nil {
				manifest.ModID = strings.TrimSpace(q.QuiltLoader.ID)
				manifest.Title = strings.TrimSpace(q.QuiltLoader.Metadata.Name)
				manifest.Version = strings.TrimSpace(q.QuiltLoader.Metadata.Version)
				manifest.Description = strings.TrimSpace(q.QuiltLoader.Metadata.Description)
				if strings.EqualFold(q.QuiltLoader.Environment, "client") {
					manifest.IsClientOnly = true
					manifest.ClientOnlyReason = "Quilt mod declared environment: client"
				}
			}
			rc.Close()
			if manifest.ModID != "" {
				finalizeManifest(&manifest, filePath)
				return manifest, nil
			}
		}
	}

	// 3. Paper / Bukkit / Spigot plugin
	for _, pFile := range []string{"paper-plugin.yml", "plugin.yml", "bungee.yml", "velocity-plugin.json"} {
		if zf := findZipFile(zr, pFile); zf != nil {
			if strings.HasSuffix(pFile, ".json") {
				if rc, err := zf.Open(); err == nil {
					var vel struct {
						ID          string `json:"id"`
						Name        string `json:"name"`
						Version     string `json:"version"`
						Description string `json:"description"`
					}
					dec := json.NewDecoder(io.LimitReader(rc, 256*1024))
					if err := dec.Decode(&vel); err == nil {
						manifest.ModID = strings.TrimSpace(vel.ID)
						manifest.Title = strings.TrimSpace(vel.Name)
						manifest.Version = strings.TrimSpace(vel.Version)
						manifest.Description = strings.TrimSpace(vel.Description)
					}
					rc.Close()
					if manifest.ModID != "" {
						finalizeManifest(&manifest, filePath)
						return manifest, nil
					}
				}
			} else {
				if rc, err := zf.Open(); err == nil {
					id, title, ver, desc := parsePluginYML(rc)
					rc.Close()
					if id != "" {
						manifest.ModID = id
						manifest.Title = title
						manifest.Version = ver
						manifest.Description = desc
						finalizeManifest(&manifest, filePath)
						return manifest, nil
					}
				}
			}
		}
	}

	// 4. Forge / NeoForge mod
	for _, mFile := range []string{"META-INF/neoforge.mods.toml", "META-INF/mods.toml"} {
		if zf := findZipFile(zr, mFile); zf != nil {
			if rc, err := zf.Open(); err == nil {
				id, title, ver, desc, isClientOnly, clientReason := parseModsTOML(rc)
				rc.Close()
				if id != "" {
					manifest.ModID = id
					manifest.Title = title
					manifest.Version = ver
					manifest.Description = desc
					manifest.IsClientOnly = isClientOnly
					manifest.ClientOnlyReason = clientReason
					finalizeManifest(&manifest, filePath)
					return manifest, nil
				}
			}
		}
	}

	finalizeManifest(&manifest, filePath)
	return manifest, nil
}

func finalizeManifest(manifest *ModManifest, filePath string) {
	if !manifest.IsClientOnly {
		if client, reason := IsClientOnlyModID(manifest.ModID); client {
			manifest.IsClientOnly = true
			manifest.ClientOnlyReason = reason
		} else if client, reason := IsClientOnlyFilename(filePath); client {
			manifest.IsClientOnly = true
			manifest.ClientOnlyReason = reason
		}
	}
}

func findZipFile(zr *zip.Reader, name string) *zip.File {
	for _, f := range zr.File {
		if strings.EqualFold(f.Name, name) {
			return f
		}
	}
	return nil
}

var (
	ymlNameRe    = regexp.MustCompile(`^(?:name|id):\s*['"]?([^'"#\r\n]+)['"]?`)
	ymlVersionRe = regexp.MustCompile(`^version:\s*['"]?([^'"#\r\n]+)['"]?`)
	ymlDescRe    = regexp.MustCompile(`^description:\s*['"]?([^'"#\r\n]+)['"]?`)

	tomlModIDRe      = regexp.MustCompile(`^modId\s*=\s*['"]([^'"]+)['"]`)
	tomlNameRe       = regexp.MustCompile(`^displayName\s*=\s*['"]([^'"]+)['"]`)
	tomlVerRe        = regexp.MustCompile(`^version\s*=\s*['"]([^'"]+)['"]`)
	tomlDescRe       = regexp.MustCompile(`^description\s*=\s*['"]([^'"]+)['"]`)
	tomlClientSideRe = regexp.MustCompile(`(?i)^clientSideOnly\s*=\s*(true|false)`)
	tomlDistRe       = regexp.MustCompile(`(?i)^dist\s*=\s*['"]?([A-Za-z_]+)['"]?`)
)

func parsePluginYML(r io.Reader) (id, title, ver, desc string) {
	scanner := bufio.NewScanner(io.LimitReader(r, 64*1024))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if id == "" {
			if m := ymlNameRe.FindStringSubmatch(line); len(m) > 1 {
				id = strings.TrimSpace(m[1])
				title = id
			}
		}
		if ver == "" {
			if m := ymlVersionRe.FindStringSubmatch(line); len(m) > 1 {
				ver = strings.TrimSpace(m[1])
			}
		}
		if desc == "" {
			if m := ymlDescRe.FindStringSubmatch(line); len(m) > 1 {
				desc = strings.TrimSpace(m[1])
			}
		}
	}
	return
}

func parseModsTOML(r io.Reader) (id, title, ver, desc string, isClientOnly bool, clientReason string) {
	scanner := bufio.NewScanner(io.LimitReader(r, 64*1024))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if id == "" {
			if m := tomlModIDRe.FindStringSubmatch(line); len(m) > 1 {
				id = strings.TrimSpace(m[1])
			}
		}
		if title == "" {
			if m := tomlNameRe.FindStringSubmatch(line); len(m) > 1 {
				title = strings.TrimSpace(m[1])
			}
		}
		if ver == "" {
			if m := tomlVerRe.FindStringSubmatch(line); len(m) > 1 {
				ver = strings.TrimSpace(m[1])
			}
		}
		if desc == "" {
			if m := tomlDescRe.FindStringSubmatch(line); len(m) > 1 {
				desc = strings.TrimSpace(m[1])
			}
		}
		if !isClientOnly {
			if m := tomlClientSideRe.FindStringSubmatch(line); len(m) > 1 && strings.EqualFold(m[1], "true") {
				isClientOnly = true
				clientReason = "Forge mod declared clientSideOnly = true"
			} else if m := tomlDistRe.FindStringSubmatch(line); len(m) > 1 && strings.EqualFold(m[1], "CLIENT") {
				isClientOnly = true
				clientReason = "NeoForge mod declared dist = CLIENT"
			}
		}
	}
	if title == "" && id != "" {
		title = id
	}
	return
}

func invalidateManifestPrefix(dir string) {
	manifestCacheMu.Lock()
	defer manifestCacheMu.Unlock()
	for key := range manifestCache {
		if key == dir || strings.HasPrefix(key, dir+string(filepath.Separator)) {
			delete(manifestCache, key)
		}
	}
}
