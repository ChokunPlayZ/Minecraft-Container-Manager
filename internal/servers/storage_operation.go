package servers

import (
	"context"
	"errors"
	"fmt"

	"github.com/docker/docker/errdefs"
)

func (s *Store) removeContainer(ctx context.Context, id string) error {
	if isDockerNil(s.docker) {
		return fmt.Errorf("container runtime unavailable")
	}
	if err := s.docker.Remove(ctx, id); err != nil && !errdefs.IsNotFound(err) {
		return fmt.Errorf("remove container: %w", err)
	}
	return nil
}

// WithSnapshotData gives a backup or restore exclusive access to server files.
// The operation receives whether it is reading from a live server.
func (s *Store) WithSnapshotData(ctx context.Context, id string, restore bool, operation func(context.Context, bool) error) error {
	mu := s.lifecycleLock(id)
	mu.Lock()
	defer mu.Unlock()
	unlock := s.lockWorld(id, true)
	defer func() { unlock() }()
	srv, err := s.Get(ctx, id)
	if err != nil {
		return err
	}
	if task := s.GetTaskProgress(id); task != nil && task.Stage != "completed" && task.Stage != "failed" {
		return ErrWorldBusy
	}
	if !restore && supportsLiveBackup(srv.ServerType) {
		s.fileEditMu.Lock()
		defer s.fileEditMu.Unlock()
		if s.nbtStopped(ctx, srv) {
			return operation(ctx, false)
		}
		return s.withLiveBackup(ctx, srv, operation)
	}

	wasRunning := srv.State == StateRunning || srv.State == StateStarting || srv.State == StateBuilding || srv.State == StateInstalling
	if _, err = s.stopLocked(ctx, id); err != nil {
		return err
	}
	srv, err = s.Get(ctx, id)
	if err != nil {
		return err
	}
	if !s.nbtStopped(ctx, srv) {
		return ErrWorldBusy
	}
	err = func() error {
		s.fileEditMu.Lock()
		defer s.fileEditMu.Unlock()
		return operation(ctx, false)
	}()
	// A backup resumes an originally running server. Restore deliberately remains stopped.
	if !restore && wasRunning {
		unlock()
		unlock = func() {}
		// The exclusive data lock must be released before startLocked takes its read lock.
		_, startErr := s.startLocked(ctx, id)
		if startErr != nil {
			err = errors.Join(err, fmt.Errorf("restart after backup: %w", startErr))
		}
	}
	return err
}
