package schedules

import (
	"context"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"
)

var (
	ErrRunning     = errors.New("this task is already running")
	ErrUnavailable = errors.New("the task scheduler is not running")
)

// Execute uses the same server actions as interactive API requests.
type Execute func(context.Context, Task) error

type Scheduler struct {
	store   *Store
	execute Execute
	logger  *log.Logger
	ctx     context.Context
	cancel  context.CancelFunc
	stopped bool
	done    chan struct{}
	workers sync.WaitGroup
	mu      sync.Mutex
	running map[string]bool
}

func NewScheduler(store *Store, execute Execute, logger *log.Logger) *Scheduler {
	if logger == nil {
		logger = log.Default()
	}
	return &Scheduler{store: store, execute: execute, logger: logger, running: make(map[string]bool)}
}

func (s *Scheduler) Start() {
	ctx, cancel := context.WithCancel(context.Background())
	// Finish before RunNow is accepted, or a new manual run would look interrupted.
	if _, err := s.store.db.ExecContext(ctx, `UPDATE scheduled_tasks SET last_status='failed', last_error='Interrupted when the panel stopped.' WHERE last_status='running'`); err != nil {
		s.logger.Printf("task scheduler: recover interrupted tasks: %v", err)
	}
	s.mu.Lock()
	s.ctx, s.cancel, s.done, s.stopped = ctx, cancel, make(chan struct{}), false
	s.mu.Unlock()
	go func() {
		defer close(s.done)
		// Do not replay missed restarts or commands after panel downtime.
		s.tick(ctx, time.Now(), true)
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				s.tick(ctx, now, false)
			}
		}
	}()
}

func (s *Scheduler) Stop() {
	s.mu.Lock()
	if s.cancel == nil {
		s.mu.Unlock()
		return
	}
	// Mark stopped under the lock so RunNow cannot add workers after Wait starts.
	s.stopped = true
	s.mu.Unlock()
	s.cancel()
	<-s.done
	s.workers.Wait()
}

func (s *Scheduler) tick(ctx context.Context, now time.Time, startup bool) {
	tasks, err := s.store.query(ctx, `SELECT `+columns+` FROM scheduled_tasks WHERE enabled=1 AND next_run_at != '' AND next_run_at <= ? ORDER BY next_run_at, id`, stamp(now))
	if err != nil {
		s.logger.Printf("task scheduler: list due: %v", err)
		return
	}
	for _, task := range tasks {
		schedule, err := Parse(task.Cron, task.Timezone)
		if err != nil {
			s.logger.Printf("task scheduler: parse %s: %v", task.ID, err)
			continue
		}
		next := schedule.Next(now)
		if next.IsZero() {
			continue
		}
		s.mu.Lock()
		busy := s.running[task.ID]
		// Claim by advancing the persisted due time before dispatch. The compare
		// also prevents a second panel process from dispatching the same run.
		result, err := s.store.db.ExecContext(ctx, `UPDATE scheduled_tasks SET next_run_at=? WHERE id=? AND enabled=1 AND next_run_at=? AND updated_at=?`, stamp(next), task.ID, task.NextRunAt, task.UpdatedAt)
		if err != nil {
			s.mu.Unlock()
			s.logger.Printf("task scheduler: claim %s: %v", task.ID, err)
			continue
		}
		claimed, err := result.RowsAffected()
		if err != nil || claimed == 0 || busy {
			s.mu.Unlock()
			continue
		}
		if startup {
			s.mu.Unlock()
			_, err := s.store.db.ExecContext(ctx, `UPDATE scheduled_tasks SET last_run_at=?, last_status='skipped', last_error='Missed while the panel was offline; waiting for the next run.' WHERE id=?`, task.NextRunAt, task.ID)
			if err != nil {
				s.logger.Printf("task scheduler: skip %s: %v", task.ID, err)
			}
			continue
		}
		s.running[task.ID] = true
		s.mu.Unlock()
		_, err = s.store.db.ExecContext(ctx, `UPDATE scheduled_tasks SET last_run_at=?, last_status='running', last_error='' WHERE id=?`, stamp(now), task.ID)
		if err != nil {
			s.mu.Lock()
			delete(s.running, task.ID)
			s.mu.Unlock()
			s.logger.Printf("task scheduler: record start %s: %v", task.ID, err)
			continue
		}
		s.workers.Add(1)
		go s.run(ctx, task)
	}
}

// RunNow starts a task immediately, outside its schedule. It runs even when the
// task is paused and leaves the next scheduled run unchanged. The task executes
// in the background; the returned task shows it as running.
func (s *Scheduler) RunNow(ctx context.Context, serverID, id string) (Task, error) {
	task, err := s.store.Get(ctx, serverID, id)
	if err != nil {
		return Task{}, err
	}
	s.mu.Lock()
	if s.ctx == nil || s.stopped {
		s.mu.Unlock()
		return Task{}, ErrUnavailable
	}
	if s.running[task.ID] {
		s.mu.Unlock()
		return Task{}, ErrRunning
	}
	s.running[task.ID] = true
	s.mu.Unlock()
	started := stamp(time.Now())
	if _, err := s.store.db.ExecContext(ctx, `UPDATE scheduled_tasks SET last_run_at=?, last_status='running', last_error='' WHERE id=? AND server_id=?`, started, task.ID, serverID); err != nil {
		s.mu.Lock()
		delete(s.running, task.ID)
		s.mu.Unlock()
		return Task{}, fmt.Errorf("record manual start: %w", err)
	}
	s.mu.Lock()
	if s.stopped {
		delete(s.running, task.ID)
		s.mu.Unlock()
		return Task{}, ErrUnavailable
	}
	s.workers.Add(1)
	runCtx := s.ctx
	s.mu.Unlock()
	// Run under the scheduler's lifetime, not the request's, so it outlives the HTTP call.
	go s.run(runCtx, task)
	task.LastRunAt, task.LastStatus, task.LastError = started, "running", ""
	return task, nil
}

func (s *Scheduler) run(parent context.Context, task Task) {
	defer s.workers.Done()
	defer func() { s.mu.Lock(); delete(s.running, task.ID); s.mu.Unlock() }()
	err := s.executeTask(parent, task)
	status, detail := "success", ""
	if err != nil {
		status, detail = "failed", err.Error()
		s.logger.Printf("task scheduler: task %s server %s: %v", task.ID, task.ServerID, err)
	}
	writeCtx, writeCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer writeCancel()
	if _, err := s.store.db.ExecContext(writeCtx, `UPDATE scheduled_tasks SET last_status=?, last_error=? WHERE id=?`, status, detail, task.ID); err != nil {
		s.logger.Printf("task scheduler: record result %s: %v", task.ID, err)
	}
}

func (s *Scheduler) executeTask(ctx context.Context, task Task) error {
	if task.Action != "chain" {
		return s.executeAction(ctx, task)
	}
	if len(task.Steps) == 0 {
		return fmt.Errorf("action chain has no steps")
	}
	for i, step := range task.Steps {
		// Each action uses the same server and executor as a standalone task.
		// Keep the chain claimed until every action (including backups) returns.
		action := task
		action.Action, action.Command, action.BackupTarget = step.Action, step.Command, step.BackupTarget
		action.Steps = nil
		var err error
		if step.Action == "delay" {
			err = wait(ctx, time.Duration(step.DelaySeconds)*time.Second)
		} else {
			err = s.executeAction(ctx, action)
		}
		if err != nil {
			return fmt.Errorf("step %d of %d (%s): %w", i+1, len(task.Steps), step.Action, err)
		}
	}
	return nil
}

func wait(ctx context.Context, duration time.Duration) error {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return ctx.Err()
	}
}

func (s *Scheduler) executeAction(parent context.Context, task Task) (err error) {
	// A single failed action must not terminate the scheduler or the panel.
	defer func() {
		if value := recover(); value != nil {
			err = fmt.Errorf("task panicked: %v", value)
		}
	}()
	timeout := 10 * time.Minute
	if task.Action == "backup" {
		timeout = 30 * time.Minute
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := s.execute(ctx, task); err != nil {
		return err
	}
	return ctx.Err()
}
