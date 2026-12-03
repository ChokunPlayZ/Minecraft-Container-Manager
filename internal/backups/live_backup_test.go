package backups

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestLiveBackupPublishesAfterSnapshotCoordination(t *testing.T) {
	for _, shutdownDuringSnapshot := range []bool{false, true} {
		name := "upload after saving resumes"
		if shutdownDuringSnapshot {
			name = "record failure and discard the archive on shutdown"
		}
		t.Run(name, func(t *testing.T) {
			s, _ := openTestStore(t)
			writeTestWorld(t, s, "server", "world")
			shutdown, stop := context.WithCancel(context.Background())
			defer stop()
			s.SetShutdownContext(shutdown)

			var resumed, uploaded bool
			s.SetDataCoordinator(func(ctx context.Context, id string, restore bool, snapshot func(context.Context, bool) error) error {
				if id != "server" || restore {
					t.Fatalf("unexpected coordination: id=%s restore=%v", id, restore)
				}
				if err := snapshot(ctx, true); err != nil {
					return err
				}
				resumed = true
				if shutdownDuringSnapshot {
					stop()
					<-ctx.Done()
					return ctx.Err()
				}
				return nil
			})
			s.client = newS3Client(S3Config{Endpoint: "https://storage.test", Bucket: "backup", Region: "test"})
			s.client.httpClient.Transport = backupRoundTrip(func(req *http.Request) (*http.Response, error) {
				if !resumed || shutdownDuringSnapshot {
					t.Fatal("upload started without a completed snapshot")
				}
				uploaded = true
				defer req.Body.Close()
				if n, err := io.Copy(io.Discard, req.Body); n == 0 || err != nil {
					t.Fatalf("staged archive was not uploaded: %d bytes, %v", n, err)
				}
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(""))}, nil
			})

			b, err := s.Backup(context.Background(), "server", "live", "s3")
			expected := StatusCompleted
			if shutdownDuringSnapshot {
				expected = StatusFailed
				if !errors.Is(err, context.Canceled) || uploaded {
					t.Fatalf("backup shutdown: uploaded=%v, err=%v", uploaded, err)
				}
			} else if err != nil || !uploaded {
				t.Fatalf("backup did not upload: uploaded=%v, err=%v", uploaded, err)
			}
			if b == nil {
				t.Fatal("backup has no record")
			}
			record, err := s.Get(context.Background(), b.ID)
			if err != nil || record.Status != expected {
				t.Fatalf("backup status=%s, err=%v; want %s", record.Status, err, expected)
			}
			assertNoStagedArchives(t, s.backupDir)
		})
	}
}
