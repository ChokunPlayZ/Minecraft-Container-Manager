package docker

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/docker/docker/api/types/container"
	"github.com/docker/docker/api/types/mount"
	"github.com/docker/docker/client"
)

const testImage = "itzg/minecraft-server:test"

// fakeDaemon is an in-process Docker Engine API daemon backed by a scripted
// sequence of image/pull/create responses. It exercises image-presence checks
// and pull-on-create without a real daemon or a bound port.
type fakeDaemon struct {
	haveImage        atomic.Bool
	pullCount        atomic.Int32
	createCount      atomic.Int32
	failFirstCreate  atomic.Bool
	missingLocaltime bool
	createdConfig    container.Config
	createdHost      container.HostConfig
}

// RoundTrip implements http.RoundTripper over the Docker Engine API.
func (d *fakeDaemon) RoundTrip(req *http.Request) (*http.Response, error) {
	p := req.URL.Path
	switch {
	case strings.HasSuffix(p, "/images/json"):
		if d.haveImage.Load() {
			return d.response(http.StatusOK, `[{"Id":"sha256:abc","RepoTags":["`+testImage+`"]}]`)
		}
		return d.response(http.StatusOK, `[]`)
	case strings.HasSuffix(p, "/images/create"):
		d.pullCount.Add(1)
		d.haveImage.Store(true)
		// Progress stream: newline-delimited JSON status objects.
		return d.response(http.StatusOK, `{"status":"pulling from `+testImage+`"}
{"status":"Pull complete"}
{"status":"Status: Downloaded newer image for `+testImage+`"}
`)
	case strings.HasSuffix(p, "/containers/create"):
		var payload struct {
			container.Config
			HostConfig container.HostConfig
		}
		if err := json.NewDecoder(req.Body).Decode(&payload); err != nil {
			return nil, err
		}
		d.createdConfig, d.createdHost = payload.Config, payload.HostConfig
		d.createCount.Add(1)
		if d.missingLocaltime && len(d.createdHost.Mounts) > 0 {
			return d.response(http.StatusBadRequest, `{"message":"invalid mount config for type \"bind\": bind source path does not exist: /etc/localtime"}`)
		}
		if d.failFirstCreate.Load() && d.createCount.Load() == 1 {
			return d.response(http.StatusNotFound, `{"message":"No such image: `+testImage+`"}`)
		}
		return d.response(http.StatusCreated, `{"Id":"container-1234"}`)
	default:
		return d.response(http.StatusNotFound, `{"message":"not found"}`)
	}
}

func (d *fakeDaemon) response(status int, body string) (*http.Response, error) {
	h := http.Header{}
	h.Set("Content-Type", "application/json")
	return &http.Response{
		StatusCode: status,
		Status:     http.StatusText(status),
		Header:     h,
		Body:       io.NopCloser(strings.NewReader(body)),
		Request:    &http.Request{Method: http.MethodGet},
	}, nil
}

// newFakeManager builds a Manager bound to the fake daemon with a fixed API
// version to avoid version-negotiation traffic.
func newFakeManager(d *fakeDaemon) *Manager {
	cli, err := client.NewClientWithOpts(
		client.WithHost("tcp://fake"),
		client.WithHTTPClient(&http.Client{Transport: d}),
		client.WithVersion("1.44"),
	)
	if err != nil {
		panic(err)
	}
	return &Manager{client: cli, host: "tcp://fake", image: testImage}
}

func TestCreatePullsImageWhenMissing(t *testing.T) {
	d := &fakeDaemon{}
	m := newFakeManager(d)
	ctx := context.Background()

	cid, err := m.Create(ctx, CreateOpts{
		ID:         "zip",
		HostPort:   25601,
		DataDir:    "/tmp/data",
		ServerType: "paper",
		Version:    "1.21.1",
		Build:      "120",
		RAMMB:      2048,
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if cid != "container-1234" {
		t.Fatalf("unexpected container id %q", cid)
	}
	if d.pullCount.Load() != 1 {
		t.Fatalf("expected 1 pull, got %d", d.pullCount.Load())
	}
	if d.createCount.Load() != 1 {
		t.Fatalf("expected 1 create, got %d", d.createCount.Load())
	}
}

func TestCreateSkipsPullWhenImagePresent(t *testing.T) {
	d := &fakeDaemon{}
	d.haveImage.Store(true)
	m := newFakeManager(d)
	ctx := context.Background()

	if _, err := m.Create(ctx, CreateOpts{
		ID:         "zip",
		HostPort:   25601,
		DataDir:    "/tmp/data",
		ServerType: "fabric",
		Version:    "1.21.1",
		Build:      "0.15.11",
		RAMMB:      4096,
	}); err != nil {
		t.Fatalf("create: %v", err)
	}
	if d.pullCount.Load() != 0 {
		t.Fatalf("expected no pull when image present, got %d", d.pullCount.Load())
	}
}

func TestCreateInheritsHostTimezone(t *testing.T) {
	for _, runtime := range []string{"docker", "podman"} {
		t.Run(runtime, func(t *testing.T) {
			d := &fakeDaemon{}
			m := newFakeManager(d)
			if runtime == "podman" {
				podman := &podmanDaemon{rootless: true}
				d = &podman.fakeDaemon
				m = newPodmanTestManager(t, podman)
			}
			d.haveImage.Store(true)
			if _, err := m.Create(context.Background(), CreateOpts{ID: "timezone", DataDir: "/tmp/data"}); err != nil {
				t.Fatal(err)
			}
			want := mount.Mount{Type: mount.TypeBind, Source: "/etc/localtime", Target: "/etc/localtime", ReadOnly: true}
			if len(d.createdHost.Mounts) != 1 || d.createdHost.Mounts[0] != want {
				t.Fatalf("mounts = %+v, want %+v", d.createdHost.Mounts, want)
			}
		})
	}
}

func TestCreateWhenHostLocaltimeIsMissing(t *testing.T) {
	d := &fakeDaemon{missingLocaltime: true}
	d.haveImage.Store(true)
	m := newFakeManager(d)
	if _, err := m.Create(context.Background(), CreateOpts{ID: "timezone", DataDir: "/tmp/data"}); err != nil {
		t.Fatal(err)
	}
	if d.createCount.Load() != 2 || len(d.createdHost.Mounts) != 0 {
		t.Fatalf("create attempts = %d, mounts = %+v, want two attempts ending without a timezone mount", d.createCount.Load(), d.createdHost.Mounts)
	}
}

func TestCreateRunsServerAsPanelUser(t *testing.T) {
	d := &fakeDaemon{}
	d.haveImage.Store(true)
	m := newFakeManager(d)
	if _, err := m.Create(context.Background(), CreateOpts{ID: "owner", DataDir: "/tmp/data", ServerType: "forge"}); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{fmt.Sprintf("MCM_UID=%d", os.Geteuid()), fmt.Sprintf("MCM_GID=%d", os.Getegid())} {
		if !containsStr(d.createdConfig.Env, want) {
			t.Errorf("server environment missing %q: %v", want, d.createdConfig.Env)
		}
	}
	entry := d.createdConfig.Entrypoint
	if len(entry) != 5 || entry[0] != "sh" || entry[1] != "-c" || entry[2] != serverBootstrapScript || entry[4] != DefaultEntryScript {
		t.Fatalf("server must bootstrap ownership and drop privileges before its main script: %v", entry)
	}
}

func TestExecUserForContainer(t *testing.T) {
	cases := []struct {
		name string
		env  []string
		want string
	}{
		{"legacy defaults", nil, "1000:1000"},
		{"legacy itzg", []string{"UID=2001", "GID=2002"}, "2001:2002"},
		{"panel user wins", []string{"MCM_UID=1001", "MCM_GID=1002", "UID=2001", "GID=2002"}, "1001:1002"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cli, err := client.NewClientWithOpts(
				client.WithHost("tcp://fake"), client.WithVersion("1.44"),
				client.WithHTTPClient(&http.Client{Transport: inspectConfigTransport{env: tc.env}}),
			)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = cli.Close() })
			m := &Manager{client: cli}
			if got := m.execUserForContainer(context.Background(), "id"); got != tc.want {
				t.Fatalf("exec user = %q, want %q", got, tc.want)
			}
		})
	}
}

type inspectConfigTransport struct {
	env []string
}

func (tr inspectConfigTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	body, err := json.Marshal(map[string]any{"Id": "id", "Config": container.Config{Env: tr.env}})
	if err != nil {
		return nil, err
	}
	return (&fakeDaemon{}).response(http.StatusOK, string(body))
}

func TestCreateRetriesAfterStaleCreateFailure(t *testing.T) {
	d := &fakeDaemon{}
	d.failFirstCreate.Store(true)
	d.haveImage.Store(true) // image present locally, but the create still races
	m := newFakeManager(d)
	ctx := context.Background()

	// The image is already local but the first create still reports the image
	// missing (a stale race); Create pulls and retries once.
	if _, err := m.Create(ctx, CreateOpts{
		ID:         "zip",
		HostPort:   25601,
		DataDir:    "/tmp/data",
		ServerType: "paper",
		Version:    "1.21.1",
		Build:      "120",
		RAMMB:      2048,
	}); err != nil {
		t.Fatalf("create: %v", err)
	}
	if d.createCount.Load() != 2 {
		t.Fatalf("expected 2 creates (retry), got %d", d.createCount.Load())
	}
	if d.pullCount.Load() != 1 {
		t.Fatalf("expected 1 pull, got %d", d.pullCount.Load())
	}
}

func TestItzgEnvBuildVars(t *testing.T) {
	cases := []struct {
		name string
		opts CreateOpts
		want []string
	}{
		{
			name: "paper",
			opts: CreateOpts{ServerType: "paper", Version: "1.21.1", Build: "120", RAMMB: 2048},
			want: []string{"TYPE=PAPER", "VERSION=1.21.1", "MEMORY=2048M", "EULA=TRUE", "BUILD_NUMBER=120"},
		},
		{
			name: "fabric",
			opts: CreateOpts{ServerType: "fabric", Version: "1.21.1", Build: "0.15.11", RAMMB: 4096},
			want: []string{"TYPE=FABRIC", "VERSION=1.21.1", "MEMORY=4096M", "EULA=TRUE", "FABRIC_LOADER=0.15.11"},
		},
		{
			name: "vanilla-no-build",
			opts: CreateOpts{ServerType: "vanilla", Version: "1.21", RAMMB: 1024},
			want: []string{"TYPE=VANILLA", "VERSION=1.21", "MEMORY=1024M", "EULA=TRUE"},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			env := itzgEnv(c.opts)
			for _, w := range c.want {
				if !containsStr(env, w) {
					t.Errorf("env %v missing %q", env, w)
				}
			}
		})
	}
}

func containsStr(xs []string, s string) bool {
	for _, x := range xs {
		if x == s {
			return true
		}
	}
	return false
}

func TestImageFilterUsesTheNameEachRuntimeListsImagesBy(t *testing.T) {
	for _, test := range []struct{ runtime, image, want string }{
		{"docker", "docker.io/library/eclipse-temurin:21-jre-alpine", "eclipse-temurin:21-jre-alpine"},
		{"docker", "docker.io/itzg/minecraft-server:latest", "itzg/minecraft-server:latest"},
		{"docker", "eclipse-temurin:21-jre-alpine", "eclipse-temurin:21-jre-alpine"},
		{"docker", "ghcr.io/example/java:21", "ghcr.io/example/java:21"},
		{"podman", "docker.io/library/eclipse-temurin:21-jre-alpine", "docker.io/library/eclipse-temurin:21-jre-alpine"},
	} {
		if got := (&Manager{runtime: test.runtime}).imageFilter(test.image); got != test.want {
			t.Errorf("%s %s: got %s, want %s", test.runtime, test.image, got, test.want)
		}
	}
}
