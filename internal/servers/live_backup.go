package servers

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/mcm-panel/mcm/internal/jars"
)

var (
	ErrLiveBackupUnavailable = errors.New("live backup requires a running server with working Minecraft save commands")
	backupLogPrefix          = regexp.MustCompile(`^(?:\[[^\]\r\n]+\] *)+: *`)
)

func supportsLiveBackup(serverType string) bool {
	switch jars.JarType(strings.ToLower(serverType)) {
	case jars.TypeFolia, jars.TypeLimbo, jars.TypeNanoLimbo, jars.TypeBungeeCord, jars.TypeWaterfall, jars.TypeVelocity, jars.TypeGeyser:
		return false
	default:
		return true
	}
}

func (s *Store) withLiveBackup(ctx context.Context, srv Server, operation func(context.Context, bool) error) (err error) {
	if srv.State != StateRunning || srv.ContainerID == "" || isDockerNil(s.docker) {
		return fmt.Errorf("%w: wait for Minecraft to finish starting or stop the server before backing up", ErrLiveBackupUnavailable)
	}
	before, err := s.docker.Inspect(ctx, srv.ContainerID)
	if err != nil {
		return fmt.Errorf("inspect before live backup: %w", err)
	}
	if before.Status != StateRunning {
		return fmt.Errorf("%w: container is %s", ErrLiveBackupUnavailable, before.Status)
	}

	const alreadyOff = "Saving is already turned off"
	resume := true
	// A command may have executed even if the response was lost or the job was
	// cancelled. Try to resume saving under an independent, bounded context.
	defer func() {
		if !resume {
			return
		}
		var resumeErr error
		for range 2 {
			_, resumeErr = s.backupCommand(context.WithoutCancel(ctx), srv, "save-on", 15*time.Second,
				"Automatic saving is now enabled", "Saving is already turned on", "Enabled level saving")
			if resumeErr == nil {
				return
			}
		}
		err = errors.Join(err, fmt.Errorf("could not confirm that automatic saving resumed (%w). Check the server console and run save-on", resumeErr))
	}()

	reply, err := s.backupCommand(ctx, srv, "save-off", 15*time.Second,
		"Automatic saving is now disabled", "Disabled level saving", alreadyOff)
	if err != nil {
		return err
	}
	if reply == alreadyOff {
		resume = false
		return fmt.Errorf("%w: automatic saving is already off. Run save-on or stop the server before backing up", ErrLiveBackupUnavailable)
	}
	if _, err := s.backupCommand(ctx, srv, "save-all flush", 2*time.Minute, "Saved the game", "Saved the world"); err != nil {
		return err
	}
	if err := operation(ctx, true); err != nil {
		return err
	}
	after, err := s.docker.Inspect(ctx, srv.ContainerID)
	if err != nil {
		return fmt.Errorf("inspect after live backup: %w", err)
	}
	if after.Status != StateRunning || after.StartedAt != before.StartedAt {
		return fmt.Errorf("%w: container stopped or restarted during the backup", ErrLiveBackupUnavailable)
	}
	return nil
}

func (s *Store) backupCommand(ctx context.Context, srv Server, command string, timeout time.Duration, confirmations ...string) (string, error) {
	confirmed := func(output string) string {
		const systemChat = "System chat: "
		for line := range strings.SplitSeq(strings.ReplaceAll(output, "\r", "\n"), "\n") {
			message := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), ">"))
			message = backupLogPrefix.ReplaceAllString(message, "")
			// The console can print a server broadcast and a system reply on one line.
			if strings.HasPrefix(message, "[Not Secure] [Server] ") {
				_, message, _ = strings.Cut(message, systemChat)
			} else {
				message = strings.TrimPrefix(message, systemChat)
			}
			// The console and RCON can concatenate the initial save message and the result.
			if result, ok := strings.CutPrefix(message, "Saving the game (this may take a moment!)"); ok {
				message = strings.TrimPrefix(strings.TrimSpace(result), systemChat)
			}
			message = strings.TrimSuffix(strings.TrimSpace(message), ".")
			for _, confirmation := range confirmations {
				if message == confirmation {
					return confirmation
				}
			}
		}
		return ""
	}
	output, err := s.consoleCommandResponse(ctx, srv, command, timeout, func(output string) bool {
		return confirmed(output) != ""
	})
	if err != nil {
		return "", fmt.Errorf("%w: confirm %s: %w", ErrLiveBackupUnavailable, command, err)
	}
	if reply := confirmed(output); reply != "" {
		return reply, nil
	}
	return "", fmt.Errorf("%w: %s returned no confirmation", ErrLiveBackupUnavailable, command)
}
