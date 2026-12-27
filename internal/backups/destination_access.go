package backups

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"unicode"
)

// AccessError reports a folder the panel's account cannot use. Command is a
// shell command that grants access, or "" when no safe command is known.
type AccessError struct {
	Message string
	Command string
}

func (e *AccessError) Error() string { return ErrInvalidDestination.Error() + ": " + e.Message }
func (e *AccessError) Unwrap() error { return ErrInvalidDestination }

// panelAccount is the account that needs access. asRoot starts a command with
// administrator rights in the place where the panel's paths are valid.
type panelAccount struct {
	uid    int
	name   string
	asRoot string
}

func currentAccount() panelAccount {
	a := panelAccount{uid: os.Getuid(), asRoot: "sudo"}
	a.name = "UID " + strconv.Itoa(a.uid)
	if u, err := user.LookupId(strconv.Itoa(a.uid)); err == nil && u.Username != "" {
		a.name = u.Username + " (" + a.name + ")"
	}
	// A container started by mcmctl uses the host's paths and user IDs. Compose
	// maps drives to other paths, so its commands must run in the container.
	if os.Getenv("MCM_PANEL_MODE") != "container" {
		for marker, engine := range map[string]string{"/.dockerenv": "docker", "/run/.containerenv": "podman"} {
			if _, err := os.Stat(marker); err == nil {
				a.asRoot = engine + " exec -u 0 mcm" // The name in both Compose files.
			}
		}
	}
	return a
}

func (s *Store) destinationAccessError(dir string, err error) error {
	if !errors.Is(err, fs.ErrPermission) {
		return fmt.Errorf("%w: cannot use %s: %v", ErrInvalidDestination, dir, err)
	}
	// Looking up a path fails when the folder above it cannot be entered.
	blocked := ""
	var pathErr *fs.PathError
	if errors.As(err, &pathErr) && pathErr.Op == "lstat" {
		blocked = filepath.Dir(pathErr.Path)
	}
	// An unknown type only means less specific advice.
	filesystem, _ := s.filesystem(dir)
	return accessAdvice(currentAccount(), dir, blocked, filesystem.Type)
}

// accessAdvice explains how to let the account use dir. blocked is a folder
// above dir that the account cannot enter, if any.
func accessAdvice(a panelAccount, dir, blocked, fsType string) *AccessError {
	denied := fmt.Sprintf("the panel runs as %s, which cannot write to %s", a.name, dir)
	advise := func(advice string, commands ...string) *AccessError {
		e := &AccessError{Message: denied + ". " + advice}
		// Control characters could change what a pasted command does.
		if !strings.ContainsFunc(dir+blocked, unicode.IsControl) {
			for i, command := range commands {
				commands[i] = a.asRoot + " " + command
			}
			e.Command = strings.Join(commands, " && ")
		}
		return e
	}
	if a.uid <= 0 {
		return advise("Check the permissions of the drive")
	}
	uid := strconv.Itoa(a.uid)

	switch fsType {
	case "vfat", "msdos", "exfat", "ntfs", "ntfs3", "fuseblk", "cifs", "smb3":
		return advise(fmt.Sprintf("This drive uses %s, where the mount options set the owner. Add uid=%s to its options, usually in /etc/fstab, and mount it again", fsType, uid))
	case "nfs", "nfs4":
		return advise(fmt.Sprintf("This is a network share. Give UID %s write access to the folder on the file server", uid))
	}
	if blocked != "" {
		return advise(fmt.Sprintf("It is not allowed to pass through %s. The command lets every account pass through that folder, but not list it", blocked),
			"chmod a+x "+shellQuote(blocked))
	}

	target := shellQuote(dir)
	info, err := os.Stat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return advise("The command creates the folder and makes that account its owner", "mkdir "+target, "chown "+uid+" "+target)
	}
	if err != nil || !info.IsDir() {
		return advise("Give that account write access to it")
	}
	// Taking over a folder used by something else, such as /etc, would break it.
	marker := filepath.Join(dir, destinationMarker)
	markerInfo, err := os.Lstat(marker)
	// chown follows links, so a linked marker is not trusted.
	marked := err == nil && markerInfo.Mode().IsRegular()
	entries, err := os.ReadDir(dir)
	if !marked && (err != nil || len(entries) > 0) {
		return advise(fmt.Sprintf("That folder may hold other files, so use a new folder inside it instead, such as %s", filepath.Join(dir, "mcm-backups")))
	}
	if marked {
		target += " " + shellQuote(marker)
	}
	return advise("The command makes that account the owner of the folder", "chown "+uid+" "+target, "chmod u+rwx "+shellQuote(dir))
}

func shellQuote(value string) string {
	if !strings.ContainsFunc(value, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("/._-", r))
	}) {
		return value
	}
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}
