package servers

import (
	"compress/gzip"
	"context"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Kinds of mod crash suspects, from most to least certain.
const (
	SuspectClientCode    = "client_code"            // the mod itself loaded client-only code
	SuspectDependency    = "dependency"             // the mod's dependency is missing or the wrong version
	SuspectAddedRecently = "added_since_last_start" // the mod is new since the last successful start
)

// ModSuspect is a mod that likely stopped the server from starting.
type ModSuspect struct {
	File   string `json:"file"`
	ModID  string `json:"mod_id,omitempty"`
	Kind   string `json:"kind"`
	Detail string `json:"detail"`
}

// ModDiagnosis explains why the last server start failed during mod loading.
type ModDiagnosis struct {
	Failed   bool         `json:"failed"`
	Suspects []ModSuspect `json:"suspects"`
	// FailedMods lists mods Forge reported as failing only because they touched
	// client classes another mod made reachable. They are victims, not causes.
	FailedMods []string `json:"failed_mods,omitempty"`
}

const maxDiagnosisLogBytes = 32 << 20

var (
	formattingCodeRe = regexp.MustCompile(`§.`)
	invalidDistRe    = regexp.MustCompile(`Attempted to load class (\S+) for invalid dist`)
	modFileRe        = regexp.MustCompile(`Mod File: (.+)`)
	failureRe        = regexp.MustCompile(`Failure message: (.+)`)
	failedToLoadRe   = regexp.MustCompile(`\(([a-z0-9_.\-]+)\) has failed to load correctly`)
	loadedModLineRe  = regexp.MustCompile(`(?m)^\t- ([a-z0-9_.\-]+) \S+$`)
)

func isVanillaClass(class string) bool {
	return strings.HasPrefix(class, "net/minecraft/") || strings.HasPrefix(class, "com/mojang/")
}

func startFailed(log string) bool {
	if strings.Contains(log, "Done (") {
		return false
	}
	return strings.Contains(log, "Failed to start the minecraft server") ||
		strings.Contains(log, "Mod Loading has failed") ||
		strings.Contains(log, "LoadingFailedException")
}

// diagnoseModLogs finds the mods behind a failed start. latestLog is the
// server's logs/latest.log and crashReport the matching FML crash report (may
// be empty). lastGoodMods and currentMods are the mod IDs listed by the last
// successful start and by this one; fileByModID maps mod IDs to enabled jars.
func diagnoseModLogs(latestLog, crashReport string, lastGoodMods, currentMods []string, fileByModID map[string]string) ModDiagnosis {
	latestLog = formattingCodeRe.ReplaceAllString(latestLog, "")
	crashReport = formattingCodeRe.ReplaceAllString(crashReport, "")
	if !startFailed(latestLog) {
		return ModDiagnosis{Suspects: []ModSuspect{}}
	}
	diag := ModDiagnosis{Failed: true, Suspects: []ModSuspect{}}
	seen := map[string]bool{}
	add := func(s ModSuspect) {
		if s.File != "" && !seen[s.File] {
			seen[s.File] = true
			diag.Suspects = append(diag.Suspects, s)
		}
	}
	victims := map[string]bool{}

	for _, section := range strings.Split(crashReport, "\n-- MOD ")[1:] {
		if end := strings.Index(section, "\nStacktrace:"); end >= 0 {
			section = section[:end]
		}
		modID := strings.TrimSpace(strings.TrimSuffix(strings.SplitN(section, "\n", 2)[0], "--"))
		var file, failure string
		if m := modFileRe.FindStringSubmatch(section); m != nil {
			file = path.Base(strings.TrimSpace(m[1]))
		}
		if m := failureRe.FindStringSubmatch(section); m != nil {
			failure = strings.TrimSpace(m[1])
		}
		switch {
		case strings.Contains(failure, " requires "):
			add(ModSuspect{File: file, ModID: modID, Kind: SuspectDependency, Detail: failure})
		default:
			if m := invalidDistRe.FindStringSubmatch(section); m != nil {
				if isVanillaClass(m[1]) {
					victims[modID] = true
				} else {
					add(ModSuspect{File: file, ModID: modID, Kind: SuspectClientCode, Detail: "Loads client-only class " + m[1]})
				}
			}
		}
	}
	for _, m := range failedToLoadRe.FindAllStringSubmatch(latestLog, -1) {
		victims[m[1]] = true
	}

	// When only vanilla client classes are named, the mod that made them
	// reachable is not identified; the mods added since the last good start
	// are the best lead.
	if len(diag.Suspects) == 0 && len(lastGoodMods) > 0 && len(currentMods) > 0 {
		before := map[string]bool{}
		for _, id := range lastGoodMods {
			before[id] = true
		}
		for _, id := range currentMods {
			if !before[id] {
				add(ModSuspect{File: fileByModID[id], ModID: id, Kind: SuspectAddedRecently, Detail: "Not loaded in the last successful start"})
			}
		}
	}
	for _, s := range diag.Suspects {
		delete(victims, s.ModID)
	}
	for id := range victims {
		diag.FailedMods = append(diag.FailedMods, id)
	}
	sort.Strings(diag.FailedMods)
	return diag
}

func loadedModIDs(log string) []string {
	var ids []string
	for _, m := range loadedModLineRe.FindAllStringSubmatch(log, -1) {
		ids = append(ids, m[1])
	}
	return ids
}

func readCapped(r io.Reader) string {
	b, _ := io.ReadAll(io.LimitReader(r, maxDiagnosisLogBytes))
	return string(b)
}

// DiagnoseModCrash reads the server's latest log, matching crash report and
// rotated logs to suggest which mods to disable after a failed start.
func (s *Store) DiagnoseModCrash(ctx context.Context, id string) (ModDiagnosis, error) {
	srv, err := s.Get(ctx, id)
	if err != nil {
		return ModDiagnosis{}, err
	}
	root, err := s.openLogRoot(id)
	if err != nil {
		return ModDiagnosis{}, err
	}
	defer root.Close()

	latestInfo, err := root.Stat("logs/latest.log")
	if err != nil {
		if os.IsNotExist(err) {
			return ModDiagnosis{Suspects: []ModSuspect{}}, nil
		}
		return ModDiagnosis{}, err
	}
	f, err := root.Open("logs/latest.log")
	if err != nil {
		return ModDiagnosis{}, err
	}
	latest := readCapped(f)
	f.Close()

	// The crash report written by this start is the newest one, at about the
	// same time as the log's last write.
	var crash string
	if entries, err := fs.ReadDir(root.FS(), "crash-reports"); err == nil {
		var newest fs.FileInfo
		for _, e := range entries {
			if info, err := e.Info(); err == nil && info.Mode().IsRegular() && (newest == nil || info.ModTime().After(newest.ModTime())) {
				newest = info
			}
		}
		if newest != nil && newest.ModTime().Sub(latestInfo.ModTime()).Abs() < 2*time.Minute {
			if cf, err := root.Open("crash-reports/" + newest.Name()); err == nil {
				crash = readCapped(cf)
				cf.Close()
			}
		}
	}

	var lastGood []string
	if entries, err := fs.ReadDir(root.FS(), "logs"); err == nil {
		sort.Slice(entries, func(i, j int) bool {
			a, _ := entries[i].Info()
			b, _ := entries[j].Info()
			return a != nil && b != nil && a.ModTime().After(b.ModTime())
		})
		for i, e := range entries {
			if i >= 50 || ctx.Err() != nil {
				break
			}
			// debug-*.log.gz rotates by size, so it can hold "Done (" with only
			// part of the mod list.
			if !strings.HasSuffix(e.Name(), ".log.gz") || strings.HasPrefix(e.Name(), "debug") {
				continue
			}
			gf, err := root.Open("logs/" + e.Name())
			if err != nil {
				continue
			}
			text := ""
			if gz, err := gzip.NewReader(gf); err == nil {
				text = readCapped(gz)
			}
			gf.Close()
			if strings.Contains(text, "Done (") {
				lastGood = loadedModIDs(text)
				break
			}
		}
	}

	fileByModID := map[string]string{}
	if dir, _, err := s.modsPath(id, srv.ServerType); err == nil {
		if entries, err := os.ReadDir(dir); err == nil {
			for _, e := range entries {
				if !strings.HasSuffix(strings.ToLower(e.Name()), ".jar") {
					continue
				}
				if m, err := inspectModJar(filepath.Join(dir, e.Name())); err == nil && m.ModID != "" {
					fileByModID[m.ModID] = e.Name()
				}
			}
		}
	}
	return diagnoseModLogs(latest, crash, lastGood, loadedModIDs(latest), fileByModID), nil
}
