package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/snxwfairies/snxwboard/internal/config"
	"github.com/snxwfairies/snxwboard/internal/store"
)

func isolate(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("SNXW_HOME", dir)
	for _, key := range []string{"SNXW_CLOUD_URL", "SNXW_CLOUD_TOKEN", "SNXW_OPS_SECRET", "SNXW_HANDLE", "SNXW_MACHINE_ID", "OPENCODE_SERVER_URL", "SNXW_ALLOW_REMOTE"} {
		t.Setenv(key, "")
	}
	return dir
}

func capture(t *testing.T, fn func() error) (string, error) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	original := os.Stdout
	os.Stdout = w
	out := make(chan string, 1)
	go func() {
		raw, _ := io.ReadAll(r)
		out <- string(raw)
	}()
	runErr := fn()
	os.Stdout = original
	w.Close()
	return <-out, runErr
}

func saveLogin(t *testing.T, dir, url string) {
	t.Helper()
	if err := config.SaveCloudEnv(dir, config.CloudEnv{CloudURL: url, CloudToken: "snxd_t", OpsSecret: "s", Handle: "@laptop", MachineID: "m"}); err != nil {
		t.Fatal(err)
	}
}

func TestHelpFlagsPrintUsageAndDoNothing(t *testing.T) {
	dir := isolate(t)
	t.Setenv("SNXW_ADDR", "not-an-address")
	saveLogin(t, dir, "http://127.0.0.1:1")
	for _, args := range [][]string{
		{"help"}, {"--help"}, {"-h"},
		{"up", "--help"}, {"up", "-h"}, {"logout", "--help"}, {"logout", "-h"},
	} {
		out, err := capture(t, func() error { return run(args) })
		if err != nil || !strings.Contains(out, "usage:") {
			t.Fatalf("%v: out=%q err=%v", args, out, err)
		}
	}
	if _, err := capture(t, func() error { return run([]string{"login", "--help"}) }); err != nil {
		t.Fatalf("login --help: %v", err)
	}
	for _, command := range []string{"up", "logout"} {
		err := run([]string{command, "--nope"})
		if err == nil || !strings.Contains(err.Error(), "unexpected argument") {
			t.Fatalf("%s --nope: err = %v", command, err)
		}
	}
	if saved, err := config.LoadCloudEnv(dir); err != nil || saved.CloudToken != "snxd_t" {
		t.Fatalf("login was touched: %+v err=%v", saved, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "events.db")); !os.IsNotExist(err) {
		t.Fatalf("daemon was started: %v", err)
	}
}

func TestWithCommit(t *testing.T) {
	settings := []debug.BuildSetting{{Key: "vcs.revision", Value: "0123456789abcdef"}, {Key: "vcs.modified", Value: "false"}}
	if got := withCommit("v1.2.3", settings); got != "v1.2.3 (0123456)" {
		t.Fatalf("clean = %q", got)
	}
	settings[1].Value = "true"
	if got := withCommit("v1.2.3", settings); got != "v1.2.3 (0123456+dirty)" {
		t.Fatalf("dirty = %q", got)
	}
	if got := withCommit("dev", nil); got != "dev" {
		t.Fatalf("no vcs = %q", got)
	}
}

func TestStatusReportsDaemonBridgeState(t *testing.T) {
	cases := []struct {
		health string
		want   string
	}{
		{`{"ok":true,"version":"v"}`, "cloud: unknown"},
		{`{"ok":true,"version":"v","cloud":{"enabled":false}}`, "restart the daemon"},
		{`{"ok":true,"version":"v","cloud":{"enabled":true,"connected":false,"handle":"@laptop","url":"u"}}`, "not connected; see the daemon log"},
		{`{"ok":true,"version":"v","cloud":{"enabled":true,"connected":true,"handle":"@laptop","url":"u"}}`, "cloud: @laptop @ u (connected)"},
	}
	for _, tc := range cases {
		dir := isolate(t)
		saveLogin(t, dir, "http://127.0.0.1:1")
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			io.WriteString(w, tc.health)
		}))
		t.Setenv("SNXW_ADDR", strings.TrimPrefix(server.URL, "http://"))
		out, err := capture(t, runStatus)
		server.Close()
		if err != nil || !strings.Contains(out, tc.want) {
			t.Fatalf("health %s: out=%q err=%v", tc.health, out, err)
		}
	}
}

func TestStatusReportsCloudEnvError(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permissions")
	}
	dir := isolate(t)
	saveLogin(t, dir, "http://127.0.0.1:1")
	if err := os.Chmod(config.CloudEnvPath(dir), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SNXW_ADDR", "127.0.0.1:1")
	out, _ := capture(t, runStatus)
	if !strings.Contains(out, "expected 600") {
		t.Fatalf("out = %q", out)
	}
}

func TestInboxIsRefusedWhileShuttingDown(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	enqueued := 0
	ingest := inboxIngest(ctx, func(store.Event) bool { enqueued++; return true })
	if err := ingest(context.Background(), store.Event{}); err != nil || enqueued != 1 {
		t.Fatalf("running: enqueued=%d err=%v", enqueued, err)
	}
	cancel()
	if err := ingest(context.Background(), store.Event{}); err == nil || enqueued != 1 {
		t.Fatalf("shutting down: enqueued=%d err=%v", enqueued, err)
	}
}

func TestPromptEOFIsNo(t *testing.T) {
	if confirmDefaultYes(strings.NewReader("")) {
		t.Fatal("EOF must count as no")
	}
	if !confirmDefaultYes(strings.NewReader("\n")) || !confirmDefaultYes(strings.NewReader("y")) {
		t.Fatal("Enter and y must still count as yes")
	}
}

func grantServer(t *testing.T) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/auth/device/start":
			io.WriteString(w, `{"device_code":"d","user_code":"U","verification_uri":"https://b.example.com/d","verification_uri_complete":"https://b.example.com/d","expires_in":600,"interval":1}`)
		case "/v1/auth/device/poll":
			json.NewEncoder(w).Encode(map[string]any{"cloud_url": "http://" + r.Host, "cloud_token": "snxd_g", "ops_secret": "o", "handle": "@laptop"})
		default:
			io.WriteString(w, `{"handle":"@laptop","workspace_id":"w"}`)
		}
	}))
	t.Cleanup(server.Close)
	originalWait := loginPollWait
	loginPollWait = func(ctx context.Context, _ time.Duration) error { return ctx.Err() }
	t.Cleanup(func() { loginPollWait = originalWait })
	return server
}

func TestCancelledOrTimedOutLoginFails(t *testing.T) {
	isolate(t)
	server := grantServer(t)
	loginPollWait = func(context.Context, time.Duration) error { return context.DeadlineExceeded }
	_, err := capture(t, func() error {
		return loginWithContext(context.Background(), loginOptions{url: server.URL, noBrowser: true, noConnect: true})
	})
	if err == nil || !strings.Contains(err.Error(), "login cancelled") {
		t.Fatalf("err = %v", err)
	}
}

func TestLoginCancelledAtConnectPromptFails(t *testing.T) {
	isolate(t)
	server := grantServer(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	originalHome, originalLook := localUserHomeDir, localToolLookPath
	localUserHomeDir = func() (string, error) { return home, nil }
	localToolLookPath = func(name string) (string, error) { return "/bin/" + name, nil }
	defer func() { localUserHomeDir, localToolLookPath = originalHome, originalLook }()
	stdinRead, stdinWrite, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	originalStdin := os.Stdin
	os.Stdin = stdinRead
	defer func() {
		os.Stdin = originalStdin
		stdinWrite.Close()
	}()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	time.AfterFunc(500*time.Millisecond, cancel)
	result := make(chan error, 1)
	_, err = capture(t, func() error {
		go func() { result <- loginWithContext(ctx, loginOptions{url: server.URL, noBrowser: true}) }()
		select {
		case err := <-result:
			return err
		case <-time.After(3 * time.Second):
			stdinWrite.Close()
			<-result
			return nil
		}
	})
	if err == nil || !strings.Contains(err.Error(), "login cancelled") {
		t.Fatalf("err = %v", err)
	}
}

func TestLogoutReportsFailedRevocation(t *testing.T) {
	for _, status := range []int{http.StatusInternalServerError, http.StatusTooManyRequests, http.StatusForbidden} {
		dir := isolate(t)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
		}))
		defer server.Close()
		saveLogin(t, dir, server.URL)
		_, err := capture(t, func() error { return runLogout() })
		if err == nil || !strings.Contains(err.Error(), "still valid on the server") || !strings.Contains(err.Error(), "restart") {
			t.Fatalf("err = %v", err)
		}
		if saved, lerr := config.LoadCloudEnv(dir); lerr != nil || saved.CloudToken != "" {
			t.Fatalf("local login kept: %+v err=%v", saved, lerr)
		}
	}
}

func TestLoginTellsRunningDaemonToRestart(t *testing.T) {
	isolate(t)
	server := grantServer(t)
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, `{"ok":true}`)
	}))
	defer daemon.Close()
	t.Setenv("SNXW_ADDR", strings.TrimPrefix(daemon.URL, "http://"))
	out, err := capture(t, func() error {
		return loginWithContext(context.Background(), loginOptions{url: server.URL, noBrowser: true, noConnect: true})
	})
	if err != nil || !strings.Contains(out, "restart it") {
		t.Fatalf("out=%q err=%v", out, err)
	}
}

func TestDaemonShutdownDeliversQueuedEvents(t *testing.T) {
	dir := isolate(t)
	var delivered atomic.Int32
	cloud := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/ops/events" {
			delivered.Add(1)
		}
		if r.URL.Path == "/v1/inbox/ws" {
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	defer cloud.Close()
	saveLogin(t, dir, cloud.URL)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := listener.Addr().String()
	listener.Close()
	t.Setenv("SNXW_ADDR", addr)
	if _, err := config.Load(); err != nil {
		t.Fatal(err)
	}

	cloudFlushInterval = time.Hour
	defer func() { cloudFlushInterval = 0 }()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- serveDaemon(ctx) }()
	deadline := time.Now().Add(5 * time.Second)
	for runEmit([]string{"note"}) != nil {
		if time.Now().After(deadline) {
			t.Fatal("daemon did not start")
		}
		time.Sleep(20 * time.Millisecond)
	}
	for {
		out, err := capture(t, runStatus)
		if err == nil && strings.Contains(out, "(connected)") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("daemon never reported its bridge: out=%q err=%v", out, err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if got := delivered.Load(); got != 0 {
		t.Fatalf("event left before shutdown (%d posts), so this would not prove the final flush", got)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("shutdown hung")
	}
	if delivered.Load() == 0 {
		t.Fatal("event accepted before shutdown never reached the cloud")
	}
}

func TestHandoffCommandExplainsOlderDaemon(t *testing.T) {
	isolate(t)
	mux := http.NewServeMux()
	mux.Handle("GET /", http.NotFoundHandler())
	server := httptest.NewServer(mux)
	defer server.Close()
	t.Setenv("SNXW_ADDR", strings.TrimPrefix(server.URL, "http://"))
	for _, args := range [][]string{{"handoff", "list"}, {"handoff", "create", "--repo", "r", "--title", "t"}} {
		if err := run(args); err == nil || !strings.Contains(err.Error(), "older than this CLI") {
			t.Fatalf("%v: err = %v", args, err)
		}
	}
}

func TestLogoutTreatsUnauthorizedAsAlreadyRevoked(t *testing.T) {
	dir := isolate(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer server.Close()
	saveLogin(t, dir, server.URL)
	out, err := capture(t, func() error { return runLogout() })
	if err != nil || !strings.Contains(out, "already invalid on the server") {
		t.Fatalf("out=%q err=%v", out, err)
	}
	if saved, lerr := config.LoadCloudEnv(dir); lerr != nil || saved.CloudToken != "" {
		t.Fatalf("local login kept: %+v err=%v", saved, lerr)
	}
}
