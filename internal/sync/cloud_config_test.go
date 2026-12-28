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
	t.Setenv("SNXW_CLOUD_TOKEN", "snxd_env_token")
	overridden := LoadConfig(dir)
	if overridden.Handle != "@override" || overridden.Token != "snxd_env_token" {
		t.Fatalf("env override failed: %+v", overridden)
	}
	if overridden.CloudURL != cfg.CloudURL || overridden.OpsSecret != cfg.OpsSecret || overridden.MachineID != cfg.MachineID {
		t.Fatalf("non-overridden fields changed: %+v", overridden)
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
