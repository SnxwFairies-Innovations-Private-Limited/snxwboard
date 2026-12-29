package cloudsync

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/snxwfairies/snxwboard/internal/config"
)

func clearCloudEnv(t *testing.T) {
	t.Helper()
	for _, key := range []string{
		"SNXW_CLOUD_URL",
		"SNXW_CLOUD_TOKEN",
		"SNXW_OPS_SECRET",
		"SNXW_HANDLE",
		"SNXW_MACHINE_ID",
	} {
		t.Setenv(key, "")
	}
}

func TestLoadConfigReadsCloudEnvAndEnvOverrides(t *testing.T) {
	clearCloudEnv(t)
	dir := t.TempDir()
	if err := config.SaveCloudEnv(dir, config.CloudEnv{
		CloudURL:   "https://api.example.com",
		CloudToken: "snxd_file_token",
		OpsSecret:  "file_ops_secret",
		Handle:     "@laptop",
		MachineID:  "machine-file",
		DeviceID:   "dev_file",
	}); err != nil {
		t.Fatalf("SaveCloudEnv: %v", err)
	}
	cfg := LoadConfig(dir)
	if !cfg.Enabled() {
		t.Fatalf("expected LoadConfig to enable cloud sync: %+v", cfg)
	}
	if cfg.CloudURL != "https://api.example.com" || cfg.Token != "snxd_file_token" ||
		cfg.OpsSecret != "file_ops_secret" || cfg.Handle != "@laptop" || cfg.MachineID != "machine-file" {
		t.Fatalf("LoadConfig mismatch: %+v", cfg)
	}
	t.Setenv("SNXW_HANDLE", "@override")
	overridden := LoadConfig(dir)
	if overridden.Handle != "@override" {
		t.Fatalf("env override failed: %+v", overridden)
	}
	if overridden.CloudURL != "" || overridden.Token != "" || overridden.OpsSecret != "" || overridden.MachineID != "" {
		t.Fatalf("env mode mixed fields from cloud.env: %+v", overridden)
	}
	if overridden.Enabled() {
		t.Fatalf("partial env config must not be enabled by mixing cloud.env values: %+v", overridden)
	}
	t.Setenv("SNXW_CLOUD_URL", "https://env.example.com")
	t.Setenv("SNXW_CLOUD_TOKEN", "snxd_env_token")
	t.Setenv("SNXW_OPS_SECRET", "env_ops_secret")
	t.Setenv("SNXW_MACHINE_ID", "env-machine")
	envOnly := LoadConfig(dir)
	if envOnly.CloudURL != "https://env.example.com" || envOnly.Token != "snxd_env_token" ||
		envOnly.OpsSecret != "env_ops_secret" || envOnly.Handle != "@override" ||
		envOnly.MachineID != "env-machine" || !envOnly.Enabled() {
		t.Fatalf("env-only config mismatch: %+v", envOnly)
	}
	for _, key := range []string{
		"SNXW_CLOUD_URL",
		"SNXW_CLOUD_TOKEN",
		"SNXW_OPS_SECRET",
		"SNXW_HANDLE",
		"SNXW_MACHINE_ID",
	} {
		t.Setenv(key, "")
	}
	emptyDir := t.TempDir()
	if LoadConfig(emptyDir).Enabled() {
		t.Fatal("expected disabled config when cloud.env and env are empty")
	}
}

func TestLoadConfigDisabledWhenFileMissing(t *testing.T) {
	clearCloudEnv(t)
	cfg := LoadConfig(t.TempDir())
	if cfg.Enabled() {
		t.Fatalf("expected disabled config, got %+v", cfg)
	}
}

func TestCloudBridgePresenceIncludesConnectedAgents(t *testing.T) {
	clearCloudEnv(t)
	presenceCh := make(chan PresencePayload, 1)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/presence" {
			var payload PresencePayload
			if err := json.NewDecoder(r.Body).Decode(&payload); err == nil {
				select {
				case presenceCh <- payload:
				default:
				}
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/v1/inbox/stream" {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		http.NotFound(w, r)
	}))
	defer ts.Close()

	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             "snxd_connected_agents",
		OpsSecret:         "test_ops_secret_agents",
		Handle:            "@laptop",
		MachineID:         "machine-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     time.Hour,
		ReconnectInitial:  time.Hour,
		ReconnectMax:      time.Hour,
	}, Options{
		ConnectedAgents: func() []string { return []string{"claude", "codex"} },
		Logger:          discardLogger(),
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer bridge.Stop()

	var payload PresencePayload
	select {
	case payload = <-presenceCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for presence post")
	}
	if len(payload.ConnectedAgents) != 2 || payload.ConnectedAgents[0] != "claude" || payload.ConnectedAgents[1] != "codex" {
		t.Fatalf("connected_agents = %v, want [claude codex]", payload.ConnectedAgents)
	}
}

func TestCloudConfigRejectsNonLoopbackHTTPURL(t *testing.T) {
	clearCloudEnv(t)
	t.Setenv("SNXW_CLOUD_URL", "http://api.example.com")
	t.Setenv("SNXW_CLOUD_TOKEN", "snxd_token")
	t.Setenv("SNXW_OPS_SECRET", "ops_secret")
	t.Setenv("SNXW_HANDLE", "@laptop")
	t.Setenv("SNXW_MACHINE_ID", "machine-1")
	if cfg := LoadConfig(t.TempDir()); cfg.Enabled() {
		t.Fatalf("non-loopback http URL must be rejected: %+v", cfg)
	}
	if bridge := New(Config{
		CloudURL:  "http://api.example.com",
		Token:     "snxd_token",
		OpsSecret: "ops_secret",
		Handle:    "@laptop",
		MachineID: "machine-1",
	}, Options{Logger: discardLogger()}); bridge != nil {
		t.Fatal("New must reject non-loopback http URL")
	}
	for _, raw := range []string{"http://localhost:8787", "http://127.0.0.1:8787", "https://api.example.com"} {
		t.Setenv("SNXW_CLOUD_URL", raw)
		cfg := LoadConfig(t.TempDir())
		if !cfg.Enabled() {
			t.Fatalf("expected %q to be accepted", raw)
		}
	}
}
