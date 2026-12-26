package api

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/mcm-panel/mcm/internal/servers"
)

func TestHandleConsoleWithoutContainerStaysOpen(t *testing.T) {
	get, id := newSeededAPI(t)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	w := get(ctx, "/api/servers/"+id+"/console")
	if ctx.Err() == nil {
		t.Fatal("stream ended before the client left, which makes browsers reconnect")
	}
	if w.Code != http.StatusOK || w.Header().Get("Content-Type") != "text/event-stream" || w.Body.Len() != 0 {
		t.Fatalf("status %d, type %q, body %q", w.Code, w.Header().Get("Content-Type"), w.Body)
	}
}

func TestPendingConsoleAttachesWhenAvailable(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	attempts := 0
	rc := newPendingConsole(ctx, time.Millisecond, func(context.Context) (io.ReadCloser, error) {
		if attempts++; attempts < 3 {
			return nil, servers.ErrNoConsole
		}
		return io.NopCloser(strings.NewReader("started")), nil
	})
	defer rc.Close()
	got, err := io.ReadAll(rc)
	if err != nil || string(got) != "started" {
		t.Fatalf("read %q, %v after %d attempts", got, err, attempts)
	}
}
