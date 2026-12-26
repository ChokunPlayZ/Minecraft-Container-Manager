package servers

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/mcm-panel/mcm/internal/db"
	"github.com/mcm-panel/mcm/internal/rcon"
)

// assertWaitsFor checks that run does not finish until release is called.
func assertWaitsFor(t *testing.T, release func(), run func() error) {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- run() }()
	select {
	case err := <-done:
		release()
		t.Fatalf("finished while the lock was held: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	release()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("did not finish after the lock was released")
	}
}

// recordRCON accepts any password and reports the commands it receives.
func recordRCON(t *testing.T) (string, <-chan string) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	commands := make(chan string, 8)
	serve := func(conn net.Conn) {
		defer conn.Close()
		for {
			var length int32
			if binary.Read(conn, binary.LittleEndian, &length) != nil || length < 10 || length > 65536 {
				return
			}
			body := make([]byte, length)
			if _, err := io.ReadFull(conn, body); err != nil {
				return
			}
			kind := binary.LittleEndian.Uint32(body[4:8])
			packet := make([]byte, 14)
			binary.LittleEndian.PutUint32(packet[:4], 10)
			copy(packet[4:8], body[:4])
			if kind == rcon.TypeAuth {
				binary.LittleEndian.PutUint32(packet[8:12], rcon.TypeAuthResponse)
			} else {
				commands <- string(body[8 : len(body)-2])
			}
			if _, err := conn.Write(packet); err != nil {
				return
			}
		}
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go serve(conn)
		}
	}()
	return listener.Addr().String(), commands
}

func newRosterStore(t *testing.T) (*Store, string, <-chan string) {
	t.Helper()
	dir := t.TempDir()
	handle, err := db.Open(filepath.Join(dir, "mcm.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { handle.Close() })
	address, commands := recordRCON(t)
	s := &Store{db: handle.DB, docker: &performanceRCONRuntime{fakeRuntime: &fakeRuntime{}, address: address}, dataDir: dir}
	id := uuid.NewString()
	insertServerForConsoleCmd(t, handle, id, StateRunning)
	if err := os.MkdirAll(s.dataPath(id), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(s.dataPath(id), "server.properties"), []byte("enable-rcon=true\nrcon.password=secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return s, id, commands
}

func TestRosterRemovalIsLockedAndSendsOnlyValidNames(t *testing.T) {
	const malformed = "Steve\nstop"
	for _, tc := range []struct {
		name, command string
		seed          func(s *Store, id string) error
		remove        func(s *Store, id, player string) error
		remaining     func(s *Store, id string) (int, error)
	}{
		{
			name: "operator", command: "deop Alex",
			seed: func(s *Store, id string) error {
				return s.writeOps(id, []OP{{Name: "Alex"}, {Name: malformed}})
			},
			remove: func(s *Store, id, player string) error { return s.RemoveOP(context.Background(), id, player) },
			remaining: func(s *Store, id string) (int, error) {
				ops, err := s.readOps(id)
				return len(ops), err
			},
		},
		{
			name: "whitelist", command: "whitelist remove Alex",
			seed: func(s *Store, id string) error {
				return s.writeWhitelist(id, []WhitelistEntry{{Name: "Alex"}, {Name: malformed}})
			},
			remove: func(s *Store, id, player string) error {
				return s.RemoveWhitelist(context.Background(), id, player)
			},
			remaining: func(s *Store, id string) (int, error) {
				entries, err := s.readWhitelist(id)
				return len(entries), err
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, id, commands := newRosterStore(t)
			if err := tc.seed(s, id); err != nil {
				t.Fatal(err)
			}

			assertWaitsFor(t, s.lockWorld(id, true), func() error { return tc.remove(s, id, malformed) })
			s.fileEditMu.Lock()
			assertWaitsFor(t, s.fileEditMu.Unlock, func() error { return tc.remove(s, id, "Alex") })

			if n, err := tc.remaining(s, id); err != nil || n != 0 {
				t.Fatalf("remaining entries = %d, %v", n, err)
			}
			select {
			case got := <-commands:
				if got != tc.command {
					t.Fatalf("first RCON command = %q, want %q", got, tc.command)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("no RCON command for a valid name")
			}
			if len(commands) != 0 {
				t.Fatalf("unexpected RCON command %q", <-commands)
			}
		})
	}
}
