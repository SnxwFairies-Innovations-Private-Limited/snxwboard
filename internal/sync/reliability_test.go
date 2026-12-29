package cloudsync

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/snxwfairies/snxwboard/internal/config"
	"github.com/snxwfairies/snxwboard/internal/fold"
	"github.com/snxwfairies/snxwboard/internal/store"
)

func testBridgeConfig(url string) Config {
	return Config{
		CloudURL:          url,
		Token:             "snxd_reliability",
		OpsSecret:         "reliability_secret",
		Handle:            "@laptop",
		MachineID:         "machine-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     time.Hour,
		ReconnectInitial:  time.Hour,
		ReconnectMax:      time.Hour,
	}
}

func TestDerivePresenceIgnoresFinishedSessions(t *testing.T) {
	finished := []fold.Session{
		{ID: "a", Status: fold.StatusDone, Repo: "done-repo", Branch: "done-branch", UpdatedAt: 50},
		{ID: "b", Status: fold.StatusFailed, Repo: "failed-repo", Branch: "failed-branch", UpdatedAt: 60},
	}
	p := derivePresence("@h", "m", finished, nil)
	if p.Status != "online" || p.Repo != "" || p.Branch != "" {
		t.Fatalf("finished sessions leaked into presence: %+v", p)
	}
	p = derivePresence("@h", "m", append(finished, fold.Session{ID: "c", Status: fold.StatusIdle, Repo: "idle-repo", Branch: "main", UpdatedAt: 1}), nil)
	if p.Status != "online" || p.Repo != "idle-repo" || p.Branch != "main" {
		t.Fatalf("idle session should be primary: %+v", p)
	}
}

type failingTransport struct{}

func (failingTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, errors.New("network is down")
}

func TestTransientOpsFailuresDoNotCountTowardsDrop(t *testing.T) {
	items := []pendingOpsEvent{{ev: OpsEvent{ID: "e1", Type: "t", Source: "s", Payload: []byte(`{}`)}}}
	for _, status := range []int{0, http.StatusInternalServerError, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusTooManyRequests} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
		}))
		opts := Options{Logger: discardLogger()}
		if status == 0 {
			opts.HTTPClient = &http.Client{Transport: failingTransport{}}
		}
		unsent, err := New(testBridgeConfig(server.URL), opts).sendPendingOpsEvents(context.Background(), items)
		server.Close()
		if err == nil || len(unsent) != 1 || unsent[0].attempts != 0 {
			t.Fatalf("status %d: unsent=%+v err=%v, want one event with no attempt counted", status, unsent, err)
		}
	}
}

func TestShutdownFlushesQueuedEvents(t *testing.T) {
	var posts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/ops/events" {
			posts.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	bridge := New(testBridgeConfig(server.URL), Options{Logger: discardLogger()})
	bridge.Start(context.Background())
	bridge.Enqueue([]store.Event{{Seq: 1, TS: 1, Source: "cli", Kind: "note"}}, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	bridge.Shutdown(ctx)
	if posts.Load() != 1 {
		t.Fatalf("ops posts = %d, want 1", posts.Load())
	}
}

func TestShutdownIsBoundedWhenCloudHangs(t *testing.T) {
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		<-release
	}))
	defer server.Close()
	defer close(release)
	bridge := New(testBridgeConfig(server.URL), Options{Logger: discardLogger()})
	bridge.Start(context.Background())
	bridge.Enqueue([]store.Event{{Seq: 1, TS: 1, Source: "cli", Kind: "note"}}, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	started := time.Now()
	bridge.Shutdown(ctx)
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("shutdown took %s", elapsed)
	}
}

func saveTestCloudEnv(t *testing.T) string {
	t.Helper()
	clearCloudEnv(t)
	dir := t.TempDir()
	if err := config.SaveCloudEnv(dir, config.CloudEnv{
		CloudURL:   "https://api.example.com",
		CloudToken: "snxd_file_token",
		OpsSecret:  "file_ops_secret",
		Handle:     "@laptop",
		MachineID:  "machine-file",
	}); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestLoadConfigNeverSendsFileTokenToAnotherOrigin(t *testing.T) {
	dir := saveTestCloudEnv(t)
	for _, other := range []string{"https://other.example.com", "https://api.example.com:8443", "http://localhost:1"} {
		t.Setenv("SNXW_CLOUD_URL", other)
		cfg, err := LoadConfigWithError(dir)
		if err == nil || !strings.Contains(err.Error(), "refusing to use") || cfg.Enabled() || cfg.Token != "" {
			t.Fatalf("%s: cfg=%+v err=%v", other, cfg, err)
		}
	}
	for _, only := range []string{"SNXW_CLOUD_TOKEN", "SNXW_OPS_SECRET"} {
		t.Setenv(only, "from_env")
		if cfg, err := LoadConfigWithError(dir); err == nil || cfg.Enabled() || cfg.OpsSecret != "" || cfg.Token != "" {
			t.Fatalf("%s alone must not unlock the other file credential: cfg=%+v err=%v", only, cfg, err)
		}
		t.Setenv(only, "")
	}
	t.Setenv("SNXW_CLOUD_TOKEN", "snxd_env_token")
	t.Setenv("SNXW_OPS_SECRET", "env_ops_secret")
	if cfg, err := LoadConfigWithError(dir); err != nil || cfg.Token != "snxd_env_token" || cfg.OpsSecret != "env_ops_secret" || !cfg.Enabled() {
		t.Fatalf("env credentials with new URL: cfg=%+v err=%v", cfg, err)
	}
	t.Setenv("SNXW_CLOUD_TOKEN", "")
	t.Setenv("SNXW_OPS_SECRET", "")
	t.Setenv("SNXW_CLOUD_URL", "https://api.example.com/")
	if cfg, err := LoadConfigWithError(dir); err != nil || cfg.Token != "snxd_file_token" {
		t.Fatalf("same origin: cfg=%+v err=%v", cfg, err)
	}
}

func TestLoadConfigReportsFileErrors(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permissions")
	}
	dir := saveTestCloudEnv(t)
	if err := os.Chmod(config.CloudEnvPath(dir), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadConfigWithError(dir); err == nil || !strings.Contains(err.Error(), "expected 600") {
		t.Fatalf("err = %v, want a permissions error", err)
	}
}

func TestWebSocketStableConnectionResetsBackoff(t *testing.T) {
	var hold atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		time.Sleep(time.Duration(hold.Load()))
		conn.CloseNow()
	}))
	defer server.Close()
	original := wsStableConnection
	wsStableConnection = 200 * time.Millisecond
	defer func() { wsStableConnection = original }()
	bridge := New(testBridgeConfig(server.URL), Options{Logger: discardLogger()})
	for _, tc := range []struct {
		held time.Duration
		want bool
	}{{0, false}, {400 * time.Millisecond, true}} {
		hold.Store(int64(tc.held))
		reset, _, err := bridge.drainInboxWSOnce(context.Background())
		if err == nil || reset != tc.want {
			t.Fatalf("held %s: reset=%v err=%v, want reset=%v", tc.held, reset, err, tc.want)
		}
	}
}

func TestCredentialRefusalDoesNotEchoURLUserinfo(t *testing.T) {
	dir := saveTestCloudEnv(t)
	for _, raw := range []string{"https://someuser:hunter2@other.example.com/p?k=hunter2", "someuser:hunter2@other.example.com"} {
		t.Setenv("SNXW_CLOUD_URL", raw)
		_, err := LoadConfigWithError(dir)
		if err == nil || strings.Contains(err.Error(), "hunter2") || strings.Contains(err.Error(), "someuser") {
			t.Fatalf("%q: err = %v", raw, err)
		}
	}
}
