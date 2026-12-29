package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/snxwfairies/snxwboard/internal/config"
)

func TestCanOpenBrowserHeadless(t *testing.T) {
	env := func(values map[string]string) func(string) string {
		return func(key string) string { return values[key] }
	}
	if canOpenBrowser("linux", env(map[string]string{"SSH_CONNECTION": "1.2.3.4 22 5.6.7.8 22"}), false) {
		t.Fatal("must not open a browser over SSH")
	}
	if canOpenBrowser("linux", env(map[string]string{"SSH_TTY": "/dev/pts/0", "DISPLAY": ":0"}), false) {
		t.Fatal("must not open a browser with SSH_TTY")
	}
	if canOpenBrowser("linux", env(map[string]string{"DISPLAY": ":0"}), true) {
		t.Fatal("--no-browser must disable auto-open")
	}
	if !canOpenBrowser("linux", env(map[string]string{"DISPLAY": ":0"}), false) {
		t.Fatal("linux desktop with DISPLAY should open a browser")
	}
	if !canOpenBrowser("linux", env(map[string]string{"WAYLAND_DISPLAY": "wayland-0"}), false) {
		t.Fatal("linux desktop with WAYLAND_DISPLAY should open a browser")
	}
	if canOpenBrowser("linux", env(map[string]string{}), false) {
		t.Fatal("headless linux must not open a browser")
	}
	if canOpenBrowser("darwin", env(map[string]string{"SSH_CLIENT": "1 2 3"}), false) {
		t.Fatal("macOS over SSH must not open a browser")
	}
}

func TestDetectLocalToolsIn(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".config", "opencode"), 0o700); err != nil {
		t.Fatal(err)
	}
	lookPath := func(name string) (string, error) {
		if name == "codex" {
			return "/usr/local/bin/codex", nil
		}
		return "", errors.New("not found")
	}
	env := func(key string) string { return "" }
	found := detectLocalToolsIn(lookPath, home, env)
	joined := strings.Join(found, ",")
	if joined != "claude,codex,opencode" {
		t.Fatalf("detected = %q, want claude,codex,opencode", joined)
	}
}

func TestLoginFlowSavesConfigVerifiesAndRespectsSlowDown(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("SNXW_HOME", dir)
	t.Setenv("SSH_CONNECTION", "1 2 3 4")
	for _, key := range []string{
		"SNXW_CLOUD_URL",
		"SNXW_CLOUD_TOKEN",
		"SNXW_OPS_SECRET",
		"SNXW_HANDLE",
		"SNXW_MACHINE_ID",
	} {
		t.Setenv(key, "")
	}

	var (
		mu           sync.Mutex
		pollCount    int
		startBody    map[string]string
		pollBodies   []map[string]string
		meAuth       string
		startCalled  int
		revokeCalled int
		revokeAuth   string
	)
	const (
		deviceCode = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
		userCode   = "SNXW-2345-6789"
		cloudToken = "snxd_connected_token_for_test"
		opsSecret  = "ops_secret_for_test_value_0123456789abcdef"
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/auth/device/start":
			startCalled++
			_ = json.NewDecoder(r.Body).Decode(&startBody)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device_code":               deviceCode,
				"user_code":                 userCode,
				"verification_uri":          "https://board.example.com/device",
				"verification_uri_complete": "https://board.example.com/device?code=" + userCode,
				"expires_in":                600,
				"interval":                  1,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/auth/device/poll":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			pollBodies = append(pollBodies, body)
			pollCount++
			w.Header().Set("Content-Type", "application/json")
			switch pollCount {
			case 1:
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "authorization_pending", "message": "Waiting", "interval": 1},
				})
			case 2:
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "slow_down", "message": "Too fast", "interval": 3},
				})
			default:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"cloud_url":    "http://" + r.Host,
					"cloud_token":  cloudToken,
					"ops_secret":   opsSecret,
					"handle":       "@laptop",
					"machine_id":   startBody["machine_id"],
					"device_id":    "dev_test_1",
					"workspace_id": "ws_test_1",
				})
			}
		case r.Method == http.MethodPost && r.URL.Path == "/v1/devices/self/revoke":
			revokeCalled++
			revokeAuth = r.Header.Get("Authorization")
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/auth/me":
			meAuth = r.Header.Get("Authorization")
			if meAuth != "Bearer "+cloudToken {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"authenticated": true,
				"handle":        "@laptop",
				"workspace_id":  "ws_test_1",
				"role":          "builder",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	var waits []time.Duration
	originalWait := loginPollWait
	loginPollWait = func(ctx context.Context, d time.Duration) error {
		waits = append(waits, d)
		return ctx.Err()
	}
	defer func() { loginPollWait = originalWait }()

	opened := 0
	originalOpen := browserOpener
	browserOpener = func(goos, rawURL string) error {
		opened++
		return nil
	}
	defer func() { browserOpener = originalOpen }()

	if err := runLogin([]string{
		"--url", server.URL,
		"--name", "test-laptop",
		"--no-connect",
	}); err != nil {
		t.Fatalf("runLogin: %v", err)
	}

	mu.Lock()
	if startCalled != 1 {
		t.Fatalf("start called %d times", startCalled)
	}
	if startBody["device_name"] != "test-laptop" || startBody["machine_id"] == "" ||
		startBody["os"] != runtime.GOOS || startBody["arch"] != runtime.GOARCH {
		t.Fatalf("start body = %+v", startBody)
	}
	if pollCount != 3 {
		t.Fatalf("poll called %d times, want 3", pollCount)
	}
	for _, body := range pollBodies {
		if body["device_code"] != deviceCode {
			t.Fatalf("poll body = %+v", body)
		}
	}
	if opend := opened; opend != 0 {
		t.Fatalf("browser opened %d times under SSH", opend)
	}
	if len(waits) != 3 || waits[0] != time.Second || waits[1] != time.Second || waits[2] != 3*time.Second {
		t.Fatalf("poll waits = %v, want [1s 1s 3s]", waits)
	}
	if meAuth != "Bearer "+cloudToken {
		t.Fatalf("auth/me Authorization = %q", meAuth)
	}

	saved, err := config.LoadCloudEnv(dir)
	if err != nil {
		t.Fatalf("LoadCloudEnv: %v", err)
	}
	if saved.CloudURL != "http://"+strings.TrimPrefix(server.URL, "http://") ||
		saved.CloudToken != cloudToken || saved.OpsSecret != opsSecret ||
		saved.Handle != "@laptop" || saved.MachineID != startBody["machine_id"] || saved.DeviceID != "dev_test_1" {
		t.Fatalf("saved cloud env = %+v", saved)
	}
	info, err := os.Stat(config.CloudEnvPath(dir))
	if err != nil {
		t.Fatalf("stat cloud.env: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("cloud.env mode = %o", info.Mode().Perm())
	}
	machineID, err := config.LoadOrCreateMachineID(dir)
	if err != nil {
		t.Fatalf("LoadOrCreateMachineID: %v", err)
	}
	if machineID != startBody["machine_id"] {
		t.Fatalf("machine_id = %q, start sent %q", machineID, startBody["machine_id"])
	}
	mu.Unlock()

	if err := runLogout(); err != nil {
		t.Fatalf("runLogout: %v", err)
	}
	mu.Lock()
	if revokeCalled != 1 || revokeAuth != "Bearer "+cloudToken {
		mu.Unlock()
		t.Fatalf("self revoke calls=%d auth=%q", revokeCalled, revokeAuth)
	}
	mu.Unlock()
	afterLogout, err := config.LoadCloudEnv(dir)
	if err != nil || afterLogout != (config.CloudEnv{}) {
		t.Fatalf("after logout = %+v err=%v", afterLogout, err)
	}
}

func TestLoginStopsOnDenialAndExpiry(t *testing.T) {
	cases := []struct {
		name string
		code string
		want string
	}{
		{name: "denied", code: "access_denied", want: "denied"},
		{name: "expired", code: "expired_token", want: "expired"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("SNXW_HOME", t.TempDir())
			t.Setenv("SSH_CONNECTION", "1 2 3 4")
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.URL.Path == "/v1/auth/device/start":
					_ = json.NewEncoder(w).Encode(map[string]any{
						"device_code":               "device-code",
						"user_code":                 "SNXW-2345-6789",
						"verification_uri":          "https://board.example.com/device",
						"verification_uri_complete": "https://board.example.com/device?code=SNXW-2345-6789",
						"expires_in":                600,
						"interval":                  1,
					})
				case r.URL.Path == "/v1/auth/device/poll":
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"error": map[string]any{"code": tc.code, "message": fmt.Sprintf("device %s", tc.code)},
					})
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			originalWait := loginPollWait
			loginPollWait = func(ctx context.Context, d time.Duration) error { return nil }
			defer func() { loginPollWait = originalWait }()
			err := loginWithContext(context.Background(), loginOptions{
				url:       server.URL,
				name:      "test",
				noBrowser: true,
				noConnect: true,
			})
			if err == nil || !strings.Contains(strings.ToLower(err.Error()), tc.want) {
				t.Fatalf("error = %v, want substring %q", err, tc.want)
			}
		})
	}
}

func TestNormaliseCloudURLRequiresHTTPSExceptLoopback(t *testing.T) {
	valid := []string{
		"https://api.snxwboard.app",
		"http://localhost:8787",
		"http://127.0.0.1:8787",
		"http://[::1]:8787",
	}
	for _, raw := range valid {
		if _, err := normaliseCloudURL(raw); err != nil {
			t.Fatalf("normaliseCloudURL(%q) = %v, want nil", raw, err)
		}
	}
	invalid := []string{
		"http://api.snxwboard.app",
		"http://192.168.1.5:8787",
		"ftp://api.snxwboard.app",
		"https://user:pass@api.snxwboard.app",
		"https://",
	}
	for _, raw := range invalid {
		if _, err := normaliseCloudURL(raw); err == nil {
			t.Fatalf("normaliseCloudURL(%q) succeeded, want error", raw)
		}
	}
	if err := validateApprovalURL("http://evil.example.com/device"); err == nil {
		t.Fatal("expected non-loopback http approval URL to be rejected")
	}
	if err := validateApprovalURL("http://127.0.0.1:3000/device"); err != nil {
		t.Fatalf("loopback approval URL rejected: %v", err)
	}
}

func TestSanitizeTerminalText(t *testing.T) {
	got := sanitizeTerminalText("ok\x1b[31mred\x7f\x00done")
	if strings.ContainsAny(got, "\x1b\x7f\x00") {
		t.Fatalf("control characters survived: %q", got)
	}
	if !strings.Contains(got, "ok") || !strings.Contains(got, "done") {
		t.Fatalf("unexpected sanitised value %q", got)
	}
}

func TestLoginRejectsUnsafeVerificationURLAndGrantOrigin(t *testing.T) {
	cases := []struct {
		name       string
		startURL   string
		grantURL   string
		wantErrSub string
	}{
		{
			name:       "unsafe verification URI",
			startURL:   "http://evil.example.com/device",
			grantURL:   "",
			wantErrSub: "unsafe verification URL",
		},
		{
			name:       "foreign grant cloud URL",
			startURL:   "https://board.example.com/device",
			grantURL:   "https://evil.example.com",
			wantErrSub: "different origin",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("SNXW_HOME", t.TempDir())
			t.Setenv("SSH_CONNECTION", "1 2 3 4")
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/v1/auth/device/start":
					_ = json.NewEncoder(w).Encode(map[string]any{
						"device_code":               "device-code",
						"user_code":                 "SNXW-2345-6789",
						"verification_uri":          tc.startURL,
						"verification_uri_complete": tc.startURL,
						"expires_in":                600,
						"interval":                  1,
					})
				case "/v1/auth/device/poll":
					cloudURL := "http://" + r.Host
					if tc.grantURL != "" {
						cloudURL = tc.grantURL
					}
					_ = json.NewEncoder(w).Encode(map[string]any{
						"cloud_url":    cloudURL,
						"cloud_token":  "snxd_grant",
						"ops_secret":   "ops",
						"handle":       "@laptop",
						"machine_id":   "m1",
						"device_id":    "dev_1",
						"workspace_id": "ws_1",
					})
				case "/v1/auth/me":
					_ = json.NewEncoder(w).Encode(map[string]any{"handle": "@laptop", "workspace_id": "ws_1"})
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			originalWait := loginPollWait
			loginPollWait = func(ctx context.Context, d time.Duration) error { return nil }
			defer func() { loginPollWait = originalWait }()
			opened := 0
			originalOpen := browserOpener
			browserOpener = func(goos, rawURL string) error {
				opened++
				return nil
			}
			defer func() { browserOpener = originalOpen }()
			err := loginWithContext(context.Background(), loginOptions{
				url:       server.URL,
				name:      "test",
				noBrowser: false,
				noConnect: true,
			})
			if err == nil || !strings.Contains(err.Error(), tc.wantErrSub) {
				t.Fatalf("error = %v, want substring %q", err, tc.wantErrSub)
			}
			if opened != 0 {
				t.Fatalf("browser opener should not run for unsafe URL; opened=%d", opened)
			}
		})
	}
}

func TestLoginRetriesTransientPollFailures(t *testing.T) {
	t.Setenv("SNXW_HOME", t.TempDir())
	t.Setenv("SSH_CONNECTION", "1 2 3 4")
	var (
		mu        sync.Mutex
		pollCount int
		failures  = 3
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/auth/device/start":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device_code":               "device-code",
				"user_code":                 "SNXW-2345-6789",
				"verification_uri":          "https://board.example.com/device",
				"verification_uri_complete": "https://board.example.com/device?code=SNXW-2345-6789",
				"expires_in":                600,
				"interval":                  1,
			})
		case "/v1/auth/device/poll":
			mu.Lock()
			pollCount++
			current := pollCount
			mu.Unlock()
			if current <= failures {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte("transient"))
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"cloud_url":    "http://" + r.Host,
				"cloud_token":  "snxd_transient",
				"ops_secret":   "ops",
				"handle":       "@laptop",
				"machine_id":   "m1",
				"device_id":    "dev_1",
				"workspace_id": "ws_1",
			})
		case "/v1/auth/me":
			_ = json.NewEncoder(w).Encode(map[string]any{"handle": "@laptop", "workspace_id": "ws_1"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	originalWait := loginPollWait
	loginPollWait = func(ctx context.Context, d time.Duration) error { return nil }
	defer func() { loginPollWait = originalWait }()
	if err := loginWithContext(context.Background(), loginOptions{
		url:       server.URL,
		name:      "test",
		noBrowser: true,
		noConnect: true,
	}); err != nil {
		t.Fatalf("loginWithContext transient retry: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if pollCount != failures+1 {
		t.Fatalf("pollCount = %d, want %d", pollCount, failures+1)
	}
}

func TestLoginRecoversFromPoll429WithRetryAfter(t *testing.T) {
	t.Setenv("SNXW_HOME", t.TempDir())
	t.Setenv("SSH_CONNECTION", "1 2 3 4")
	var (
		mu        sync.Mutex
		pollCount int
		waits     []time.Duration
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/auth/device/start":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device_code":               "device-code",
				"user_code":                 "SNXW-2345-6789",
				"verification_uri":          "https://board.example.com/device",
				"verification_uri_complete": "https://board.example.com/device?code=SNXW-2345-6789",
				"expires_in":                600,
				"interval":                  1,
			})
		case "/v1/auth/device/poll":
			mu.Lock()
			pollCount++
			current := pollCount
			mu.Unlock()
			if current == 1 {
				w.Header().Set("Retry-After", "2")
				w.WriteHeader(http.StatusTooManyRequests)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "rate_limited", "message": "Too many requests"},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"cloud_url":    "http://" + r.Host,
				"cloud_token":  "snxd_retry_after",
				"ops_secret":   "ops",
				"handle":       "@laptop",
				"machine_id":   "m1",
				"device_id":    "dev_1",
				"workspace_id": "ws_1",
			})
		case "/v1/auth/me":
			_ = json.NewEncoder(w).Encode(map[string]any{"handle": "@laptop", "workspace_id": "ws_1"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	originalWait := loginPollWait
	loginPollWait = func(ctx context.Context, d time.Duration) error {
		mu.Lock()
		waits = append(waits, d)
		mu.Unlock()
		return nil
	}
	defer func() { loginPollWait = originalWait }()
	if err := loginWithContext(context.Background(), loginOptions{
		url:       server.URL,
		name:      "test",
		noBrowser: true,
		noConnect: true,
	}); err != nil {
		t.Fatalf("loginWithContext retry after 429: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if pollCount != 2 {
		t.Fatalf("pollCount = %d, want 2", pollCount)
	}
	if len(waits) < 2 || waits[0] != time.Second || waits[1] != 2*time.Second {
		t.Fatalf("waits = %v, want [1s 2s]", waits)
	}
}

func TestLogin429RetryAfterKeepsLargerPollInterval(t *testing.T) {
	t.Setenv("SNXW_HOME", t.TempDir())
	t.Setenv("SSH_CONNECTION", "1 2 3 4")
	var (
		mu        sync.Mutex
		pollCount int
		waits     []time.Duration
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/auth/device/start":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device_code":               "device-code",
				"user_code":                 "SNXW-2345-6789",
				"verification_uri":          "https://board.example.com/device",
				"verification_uri_complete": "https://board.example.com/device?code=SNXW-2345-6789",
				"expires_in":                600,
				"interval":                  5,
			})
		case "/v1/auth/device/poll":
			mu.Lock()
			pollCount++
			current := pollCount
			mu.Unlock()
			if current <= 2 {
				w.Header().Set("Retry-After", "1")
				w.WriteHeader(http.StatusTooManyRequests)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "rate_limited", "message": "Too many requests"},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"cloud_url":    "http://" + r.Host,
				"cloud_token":  "snxd_retry_interval",
				"ops_secret":   "ops",
				"handle":       "@laptop",
				"machine_id":   "m1",
				"device_id":    "dev_1",
				"workspace_id": "ws_1",
			})
		case "/v1/auth/me":
			_ = json.NewEncoder(w).Encode(map[string]any{"handle": "@laptop", "workspace_id": "ws_1"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	originalWait := loginPollWait
	loginPollWait = func(ctx context.Context, d time.Duration) error {
		mu.Lock()
		waits = append(waits, d)
		mu.Unlock()
		return nil
	}
	defer func() { loginPollWait = originalWait }()
	if err := loginWithContext(context.Background(), loginOptions{
		url:       server.URL,
		name:      "test",
		noBrowser: true,
		noConnect: true,
	}); err != nil {
		t.Fatalf("loginWithContext retry after 429: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if pollCount != 3 {
		t.Fatalf("pollCount = %d, want 3", pollCount)
	}
	if len(waits) != 3 || waits[0] != 5*time.Second || waits[1] != 5*time.Second || waits[2] != 5*time.Second {
		t.Fatalf("waits = %v, want [5s 5s 5s]", waits)
	}
}
