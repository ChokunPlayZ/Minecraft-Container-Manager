package servers

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/docker/docker/pkg/stdcopy"
	"github.com/mcm-panel/mcm/internal/docker"
)

type backupConsoleRuntime struct {
	fakeRuntime
	log             string
	replies         map[string][]string
	containerOutput bool
	output          *bytes.Buffer
}

func (r *backupConsoleRuntime) LogsSince(_ context.Context, _ string, _ time.Time) (io.ReadCloser, error) {
	r.output = &bytes.Buffer{}
	return io.NopCloser(r.output), nil
}

func (r *backupConsoleRuntime) SendConsole(ctx context.Context, id, command string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := r.fakeRuntime.SendConsole(ctx, id, command); err != nil {
		return err
	}
	replies := r.replies[command]
	if len(replies) == 0 {
		return errors.New("connection closed before command confirmation")
	}
	r.replies[command] = replies[1:]
	if r.containerOutput {
		if r.output == nil {
			return errors.New("container log stream was not opened before sending the command")
		}
		_, err := stdcopy.NewStdWriter(r.output, stdcopy.Stdout).Write([]byte(replies[0] + "\n"))
		return err
	}
	f, err := os.OpenFile(r.log, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.WriteString("[00:00:00] [Server thread/INFO]: " + replies[0] + "\n")
	return err
}

func TestLiveBackupCoordinatesWorldSaving(t *testing.T) {
	archiveErr := errors.New("archive write failed")
	for _, tc := range []struct {
		name            string
		replies         map[string][]string
		containerOutput bool
		archiveErr      error
		cancel          bool
		wantArchive     bool
		wantErr         error
		wantDetail      string
		commands        []string
	}{
		{
			name: "flush then archive and resume",
			replies: map[string][]string{
				"save-off":       {"Automatic saving is now disabled"},
				"save-all flush": {"Saving the game (this may take a moment!)\n[00:00:00] [Server thread/INFO]: Saved the game"},
				"save-on":        {"Automatic saving is now enabled"},
			},
			wantArchive: true,
			commands:    []string{"save-off", "save-all flush", "save-on"},
		},
		{
			name: "confirm system chat from the container despite an existing log file",
			replies: map[string][]string{
				"save-off":       {"> [Not Secure] [Server] Backing up...System chat: Automatic saving is now disabled\n> "},
				"save-all flush": {"[00:00:00] [Server thread/INFO]: System chat: Saving the game (this may take a moment!)System chat: Saved the game"},
				"save-on":        {"System chat: Automatic saving is now enabled"},
			},
			containerOutput: true,
			wantArchive:     true,
			commands:        []string{"save-off", "save-all flush", "save-on"},
		},
		{
			name: "rollback after unconfirmed save-off",
			replies: map[string][]string{
				"save-on": {"System chat: Saving is already turned on"},
			},
			wantErr:    ErrLiveBackupUnavailable,
			wantDetail: "confirm save-off",
			commands:   []string{"save-off", "save-on"},
		},
		{
			name: "rollback after unconfirmed flush",
			replies: map[string][]string{
				"save-off": {"Automatic saving is now disabled"},
				"save-on":  {"Automatic saving is now enabled"},
			},
			wantErr:    ErrLiveBackupUnavailable,
			wantDetail: "confirm save-all flush",
			commands:   []string{"save-off", "save-all flush", "save-on"},
		},
		{
			name: "resume saving even when archive was cancelled",
			replies: map[string][]string{
				"save-off":       {"Automatic saving is now disabled"},
				"save-all flush": {"Saved the game"},
				"save-on":        {"Automatic saving is now enabled"},
			},
			archiveErr:  context.Canceled,
			cancel:      true,
			wantArchive: true,
			wantErr:     context.Canceled,
			commands:    []string{"save-off", "save-all flush", "save-on"},
		},
		{
			name: "report resume failure alongside archive failure",
			replies: map[string][]string{
				"save-off":       {"Automatic saving is now disabled"},
				"save-all flush": {"Saved the game"},
			},
			archiveErr:  archiveErr,
			wantArchive: true,
			wantErr:     archiveErr,
			wantDetail:  "could not confirm that automatic saving resumed",
			commands:    []string{"save-off", "save-all flush", "save-on", "save-on"},
		},
		{
			name: "preserve already disabled autosaving",
			replies: map[string][]string{
				"save-off": {"System chat: Saving is already turned off."},
			},
			wantErr:    ErrLiveBackupUnavailable,
			wantDetail: "automatic saving is already off",
			commands:   []string{"save-off"},
		},
		{
			name: "ignore player chat containing a save confirmation",
			replies: map[string][]string{
				"save-off":       {"[Not Secure] <Steve> System chat: Saving is already turned off\nSystem chat: Automatic saving is now disabled"},
				"save-all flush": {"Saved the game"},
				"save-on":        {"Automatic saving is now enabled"},
			},
			wantArchive: true,
			commands:    []string{"save-off", "save-all flush", "save-on"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, srv := newPerformanceStore(t, "vanilla", "1.21.1", StateRunning)
			log := filepath.Join(s.dataPath(srv.ID), "logs", "latest.log")
			if err := os.MkdirAll(filepath.Dir(log), 0o755); err != nil {
				t.Fatal(err)
			}
			// Old confirmations must be ignored by the log reader.
			if err := os.WriteFile(log, []byte("[00:00:00] [Server thread/INFO]: Saved the game\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			runtime := &backupConsoleRuntime{log: log, replies: tc.replies, containerOutput: tc.containerOutput}
			runtime.inspectState = &docker.ContainerState{Status: StateRunning, StartedAt: "original"}
			s.docker = runtime
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			archived := false
			err := s.WithSnapshotData(ctx, srv.ID, false, func(_ context.Context, live bool) error {
				archived = true
				if !live || !slices.Equal(runtime.consoleCommands, []string{"save-off", "save-all flush"}) {
					t.Fatalf("archive started before the live save sequence: %v", runtime.consoleCommands)
				}
				if tc.cancel {
					cancel()
				}
				return tc.archiveErr
			})
			if archived != tc.wantArchive || !errors.Is(err, tc.wantErr) {
				t.Fatalf("archived=%v, err=%v; want archived=%v, err=%v", archived, err, tc.wantArchive, tc.wantErr)
			}
			if tc.wantDetail != "" && !strings.Contains(err.Error(), tc.wantDetail) {
				t.Fatalf("error missing %q: %v", tc.wantDetail, err)
			}
			if !slices.Equal(runtime.consoleCommands, tc.commands) {
				t.Fatalf("commands=%v; want %v", runtime.consoleCommands, tc.commands)
			}
			if runtime.stopCalled || runtime.inspectState.StartedAt != "original" {
				t.Fatal("server was stopped or restarted during live backup")
			}
		})
	}
}

func TestSnapshotDataForStoppedBackupsProxiesAndRestores(t *testing.T) {
	for _, tc := range []struct {
		name, kind, initialState, command, finalState string
		restore                                       bool
	}{
		{"stopped backup", "vanilla", StateStopped, "", StateStopped, false},
		{"proxy backup", "velocity", StateRunning, "shutdown", StateRunning, false},
		{"restore", "vanilla", StateRunning, "stop", StateStopped, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, srv := newPerformanceStore(t, tc.kind, "1.21.1", tc.initialState)
			ctx := context.Background()
			list, err := s.List(ctx)
			wantStop := tc.kind == "velocity"
			if err != nil || len(list) != 1 || list[0].BackupRequiresStop != wantStop || srv.BackupRequiresStop != wantStop {
				t.Fatalf("backup stop requirement for %s: Get = %v, List = %+v, err = %v", tc.kind, srv.BackupRequiresStop, list, err)
			}
			runtime := &fakeRuntime{
				inspectState: &docker.ContainerState{Status: tc.initialState},
				existing:     map[string]bool{srv.ContainerID: true},
			}
			s.docker = runtime
			err = s.WithSnapshotData(ctx, srv.ID, tc.restore, func(_ context.Context, live bool) error {
				if live || runtime.inspectState.Status != StateStopped {
					t.Fatal("offline snapshot was taken with an active server")
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			var commands []string
			if tc.command != "" {
				commands = []string{tc.command}
			}
			if runtime.inspectState.Status != tc.finalState || !slices.Equal(runtime.consoleCommands, commands) {
				t.Fatalf("state=%s, commands=%v; want %s, %v", runtime.inspectState.Status, runtime.consoleCommands, tc.finalState, commands)
			}
		})
	}
}
