package cloudsync

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/snxwfairies/snxwboard/internal/fold"
	"github.com/snxwfairies/snxwboard/internal/store"
)

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func gunzipBytes(raw []byte) ([]byte, error) {
	gr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	defer gr.Close()
	return io.ReadAll(gr)
}

func TestCloudSyncDisabledByDefault(t *testing.T) {
	envKeys := []string{
		"SNXW_CLOUD_URL",
		"SNXW_CLOUD_TOKEN",
		"SNXW_OPS_SECRET",
		"SNXW_HANDLE",
		"SNXW_MACHINE_ID",
	}
	for _, k := range envKeys {
		t.Setenv(k, "")
	}

	cfg := ConfigFromEnv()
	if cfg.Enabled() {
		t.Fatal("expected cloud sync to be disabled when env vars are unset")
	}
	var nilBridge *Bridge = New(cfg, Options{Logger: discardLogger()})
	if nilBridge != nil {
		t.Fatal("expected New to return nil when disabled")
	}
	nilBridge.Start(context.Background())
	nilBridge.Enqueue([]store.Event{{Kind: "tool.start"}}, nil)
	if nilBridge.LastEventID() != "" {
		t.Fatal("nil bridge LastEventID must be empty")
	}
	nilBridge.Stop()

	full := map[string]string{
		"SNXW_CLOUD_URL":   "https://board.example.com",
		"SNXW_CLOUD_TOKEN": "fake-cloud-token-0001",
		"SNXW_OPS_SECRET":  "fake-ops-secret-0001",
		"SNXW_HANDLE":      "@builder-1",
		"SNXW_MACHINE_ID":  "workstation-1",
	}
	for _, missing := range envKeys {
		t.Run("missing_"+missing, func(t *testing.T) {
			for k, v := range full {
				if k == missing {
					t.Setenv(k, "")
				} else {
					t.Setenv(k, v)
				}
			}
			if ConfigFromEnv().Enabled() {
				t.Fatalf("expected cloud sync disabled when %s is unset", missing)
			}
		})
	}
}

func TestCloudBridgeRedactsBeforeSigning(t *testing.T) {
	const (
		cloudToken = "fake-cloud-token-123"
		opsSecret  = "fake-ops-secret-123"
		handle     = "@builder-1"
		machineID  = "workstation-1"
	)
	rawKey := "sk-" + strings.Repeat("x", 24)
	rawGH := "ghp_" + strings.Repeat("x", 36)

	var (
		mu             sync.Mutex
		presenceBodies [][]byte
		opsRawWire     []byte
		opsTS          string
		opsSig         string
		opsAuthHeader  string
		sigErrors      []string
	)
	presenceDone := make(chan struct{}, 4)
	eventsDone := make(chan struct{}, 4)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/presence":
			body, _ := io.ReadAll(r.Body)
			if r.Header.Get("Authorization") != "Bearer "+cloudToken {
				mu.Lock()
				sigErrors = append(sigErrors, "presence missing bearer token")
				mu.Unlock()
			}
			mu.Lock()
			presenceBodies = append(presenceBodies, body)
			mu.Unlock()
			select {
			case presenceDone <- struct{}{}:
			default:
			}
			w.WriteHeader(http.StatusOK)

		case r.Method == http.MethodPost && r.URL.Path == "/v1/ops/events":
			raw, _ := io.ReadAll(r.Body)
			tsHeader := r.Header.Get(HeaderOpsTimestamp)
			sigHeader := r.Header.Get(HeaderOpsSignature)
			want := "sha256=" + SignPayload(opsSecret, tsHeader, raw)
			if tsHeader == "" || sigHeader != want {
				mu.Lock()
				sigErrors = append(sigErrors, fmt.Sprintf("bad ops sig: ts=%q got=%q want=%q", tsHeader, sigHeader, want))
				mu.Unlock()
			}
			mu.Lock()
			opsRawWire = raw
			opsTS = tsHeader
			opsSig = sigHeader
			opsAuthHeader = r.Header.Get("Authorization")
			mu.Unlock()
			select {
			case eventsDone <- struct{}{}:
			default:
			}
			w.WriteHeader(http.StatusOK)

		case r.Method == http.MethodGet && r.URL.Path == "/v1/inbox/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	cfg := Config{
		CloudURL:          ts.URL,
		Token:             cloudToken,
		OpsSecret:         opsSecret,
		Handle:            handle,
		MachineID:         machineID,
		HeartbeatInterval: 100 * time.Millisecond,
		FlushInterval:     25 * time.Millisecond,
		MaxBatchSize:      10,
		QueueSize:         32,
		ReconnectInitial:  20 * time.Millisecond,
		ReconnectMax:      50 * time.Millisecond,
	}

	bridge := New(cfg, Options{
		Sessions: func(context.Context) ([]fold.Session, error) {
			return []fold.Session{{
				ID:        "sess-1",
				Source:    "claude",
				Repo:      "snxwboard",
				Branch:    "feat/" + rawKey,
				Status:    fold.StatusRunning,
				UpdatedAt: 100,
			}}, nil
		},
		Logger: discardLogger(),
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer bridge.Stop()

	bridge.Enqueue(
		[]store.Event{{
			Seq:     1,
			TS:      time.Now().UnixMilli(),
			Source:  "claude",
			Session: "sess-1",
			Kind:    fold.KindToolStart,
			Body:    json.RawMessage(`{"tool":"Bash","command":"curl -H 'Authorization: Bearer ` + rawGH + `' https://example.com"}`),
		}},
		[]fold.Session{{ID: "sess-1", Status: fold.StatusRunning, Title: "Key " + rawKey}},
	)

	select {
	case <-presenceDone:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for POST /v1/presence")
	}
	select {
	case <-eventsDone:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for POST /v1/ops/events")
	}

	mu.Lock()
	defer mu.Unlock()
	if len(sigErrors) > 0 {
		t.Fatalf("verification errors: %v", sigErrors)
	}
	if opsAuthHeader != "" {
		t.Fatalf("POST /v1/ops/events unexpectedly sent Authorization header for non-device token")
	}

	var presence PresencePayload
	if err := json.Unmarshal(presenceBodies[0], &presence); err != nil {
		t.Fatalf("unmarshal presence: %v", err)
	}
	if presence.Handle != handle || presence.MachineID != machineID || presence.Status != "running" || presence.Repo != "snxwboard" {
		t.Fatalf("presence = %+v", presence)
	}
	if strings.Contains(string(presenceBodies[0]), rawKey) || !strings.Contains(presence.Branch, "[redacted]") {
		t.Fatalf("presence did not redact branch secret: %s", presenceBodies[0])
	}

	plain, err := gunzipBytes(opsRawWire)
	if err != nil {
		t.Fatalf("gunzip ops wire bytes: %v", err)
	}
	if strings.Contains(string(plain), rawGH) || strings.Contains(string(plain), rawKey) {
		t.Fatalf("signed ops payload leaked secret: %s", plain)
	}
	if !strings.Contains(string(plain), "[redacted]") {
		t.Fatalf("signed ops payload missing [redacted]: %s", plain)
	}

	unredactedPlain := bytes.Replace(plain, []byte("[redacted]"), []byte(rawGH), 1)
	var unredactedBuf bytes.Buffer
	gz := gzip.NewWriter(&unredactedBuf)
	_, _ = gz.Write(unredactedPlain)
	_ = gz.Close()
	if opsSig == "sha256="+SignPayload(opsSecret, opsTS, unredactedBuf.Bytes()) {
		t.Fatal("signature matched unredacted bytes; expected redaction before signing")
	}
}

func TestCloudBridgeOutboundGzipBatchHMAC(t *testing.T) {
	const (
		cloudToken = "fake-cloud-token-gzip"
		opsSecret  = "fake-gzip-hmac-secret"
		handle     = "@builder-1"
		machineID  = "workstation-1"
	)
	rawKey := "sk-" + strings.Repeat("x", 24)

	type capturedReq struct {
		contentType     string
		contentEncoding string
		timestamp       string
		signature       string
		rawBody         []byte
	}

	var (
		mu       sync.Mutex
		captured []capturedReq
	)
	gotBatch := make(chan struct{}, 4)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/presence":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/ops/events":
			raw, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			mu.Lock()
			captured = append(captured, capturedReq{
				contentType:     r.Header.Get("Content-Type"),
				contentEncoding: r.Header.Get("Content-Encoding"),
				timestamp:       r.Header.Get(HeaderOpsTimestamp),
				signature:       r.Header.Get(HeaderOpsSignature),
				rawBody:         raw,
			})
			mu.Unlock()
			select {
			case gotBatch <- struct{}{}:
			default:
			}
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/inbox/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	cfg := Config{
		CloudURL:          ts.URL,
		Token:             cloudToken,
		OpsSecret:         opsSecret,
		Handle:            handle,
		MachineID:         machineID,
		HeartbeatInterval: time.Hour,
		FlushInterval:     40 * time.Millisecond,
		MaxBatchSize:      10,
		QueueSize:         32,
		ReconnectInitial:  time.Hour,
		ReconnectMax:      time.Hour,
	}

	bridge := New(cfg, Options{Logger: discardLogger()})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer bridge.Stop()

	const wantCount = 3
	nowMS := time.Now().UnixMilli()
	bridge.Enqueue(
		[]store.Event{
			{
				Seq:     1,
				TS:      nowMS,
				Source:  "claude",
				Session: "sess-batch",
				Kind:    fold.KindToolStart,
				Body:    json.RawMessage(`{"tool":"Read","path":"server.go"}`),
			},
			{
				Seq:     2,
				TS:      nowMS + 1,
				Source:  "claude",
				Session: "sess-batch",
				Kind:    fold.KindToolEnd,
				Body:    json.RawMessage(`{"tool":"Bash","token":"` + rawKey + `"}`),
			},
			{
				Seq:     3,
				TS:      nowMS + 2,
				Source:  "codex",
				Session: "sess-batch-2",
				Kind:    fold.KindAttention,
				Body:    json.RawMessage(`{"reason":"ready"}`),
			},
		},
		nil,
	)

	select {
	case <-gotBatch:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for gzipped ops batch")
	}

	time.Sleep(80 * time.Millisecond)

	mu.Lock()
	defer mu.Unlock()
	if len(captured) != 1 {
		t.Fatalf("got %d POST /v1/ops/events requests, want 1 single batch request", len(captured))
	}
	req := captured[0]
	if req.contentEncoding != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", req.contentEncoding)
	}
	if req.contentType != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", req.contentType)
	}
	if req.timestamp == "" {
		t.Fatal("missing x-ops-timestamp header")
	}

	mac := hmac.New(sha256.New, []byte(opsSecret))
	_, _ = mac.Write([]byte(req.timestamp + "."))
	_, _ = mac.Write(req.rawBody)
	wantSig := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	if req.signature != wantSig {
		t.Fatalf("x-ops-signature = %q, want %q", req.signature, wantSig)
	}

	plain, err := gunzipBytes(req.rawBody)
	if err != nil {
		t.Fatalf("gunzip ops batch: %v", err)
	}
	if strings.Contains(string(plain), rawKey) {
		t.Fatalf("decompressed batch leaked secret: %s", plain)
	}

	var env OpsEventEnvelope
	if err := json.Unmarshal(plain, &env); err != nil {
		t.Fatalf("unmarshal OpsEventEnvelope: %v (raw=%s)", err, plain)
	}
	if len(env.Events) != wantCount {
		t.Fatalf("batch event count = %d, want %d", len(env.Events), wantCount)
	}
	if env.Events[0].Type != fold.KindToolStart || env.Events[0].Source != "claude" || env.Events[0].ID == "" {
		t.Fatalf("event[0] = %+v", env.Events[0])
	}
	if !strings.Contains(string(env.Events[1].Payload), "[redacted]") {
		t.Fatalf("event[1] payload not redacted: %s", env.Events[1].Payload)
	}
	if env.Events[2].Type != fold.KindAttention || env.Events[2].Source != "codex" {
		t.Fatalf("event[2] = %+v", env.Events[2])
	}
}

func TestCloudBridgeNeverBlocksIngestAndBoundedQueue(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer ts.Close()

	const queueCap = 32
	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             "fake-cloud-token-queue",
		OpsSecret:         "fake-ops-secret-queue",
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     time.Hour,
		MaxBatchSize:      10,
		QueueSize:         queueCap,
		ReconnectInitial:  time.Hour,
		ReconnectMax:      time.Hour,
	}, Options{
		HTTPClient:   &http.Client{Timeout: 50 * time.Millisecond},
		StreamClient: &http.Client{Timeout: 50 * time.Millisecond},
		Logger:       discardLogger(),
	})

	start := time.Now()
	const burst = 5000
	events := make([]store.Event, burst)
	for i := range events {
		events[i] = store.Event{
			Seq:     int64(i + 1),
			TS:      start.UnixMilli(),
			Source:  "claude",
			Session: "s1",
			Kind:    fold.KindToolStart,
			Body:    json.RawMessage(`{"tool":"Read"}`),
		}
	}
	bridge.Enqueue(events, nil)
	elapsed := time.Since(start)
	if elapsed > time.Second {
		t.Fatalf("Enqueue blocked for %v on full outbox", elapsed)
	}
	if got := len(bridge.outbox); got != queueCap {
		t.Fatalf("outbox length = %d, want bounded cap %d", got, queueCap)
	}
	if cap(bridge.outbox) != queueCap {
		t.Fatalf("outbox capacity = %d, want %d", cap(bridge.outbox), queueCap)
	}
}

func TestCloudBridgeOutboundBackoffOnFailure(t *testing.T) {
	var attempts atomic.Int32
	firstFailed := make(chan struct{}, 1)
	recovered := make(chan struct{}, 1)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/ops/events":
			n := attempts.Add(1)
			if n == 1 {
				http.Error(w, "upstream down", http.StatusInternalServerError)
				select {
				case firstFailed <- struct{}{}:
				default:
				}
				return
			}
			select {
			case recovered <- struct{}{}:
			default:
			}
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/presence":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/inbox/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             "fake-cloud-token-backoff",
		OpsSecret:         "fake-ops-secret-backoff",
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     15 * time.Millisecond,
		MaxBatchSize:      1,
		QueueSize:         16,
		ReconnectInitial:  250 * time.Millisecond,
		ReconnectMax:      500 * time.Millisecond,
	}, Options{Logger: discardLogger()})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer bridge.Stop()

	bridge.Enqueue([]store.Event{{Seq: 1, Source: "claude", Session: "s1", Kind: fold.KindToolStart, Body: json.RawMessage(`{}`)}}, nil)
	select {
	case <-firstFailed:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first failed ops attempt")
	}

	bridge.Enqueue([]store.Event{{Seq: 2, Source: "claude", Session: "s1", Kind: fold.KindToolEnd, Body: json.RawMessage(`{}`)}}, nil)
	time.Sleep(60 * time.Millisecond)
	if got := attempts.Load(); got != 1 {
		t.Fatalf("attempts during backoff = %d, want 1", got)
	}

	select {
	case <-recovered:
	case <-time.After(3 * time.Second):
		t.Fatalf("bridge did not recover after backoff (attempts=%d)", attempts.Load())
	}
}

func TestCloudBridgeNoSecretInLogs(t *testing.T) {
	const (
		cloudToken = "fake-super-secret-cloud-bearer-token-xyz"
		opsSecret  = "fake-super-secret-ops-hmac-key-xyz"
	)
	inlineSecret := "sk-" + strings.Repeat("y", 24)

	var (
		logMu        sync.Mutex
		logBuf       bytes.Buffer
		hitPresence  atomic.Bool
		hitOpsEvents atomic.Bool
		hitInbox     atomic.Bool
	)
	logger := slog.New(slog.NewTextHandler(&syncWriter{mu: &logMu, w: &logBuf}, &slog.HandlerOptions{
		Level: slog.LevelDebug,
	}))

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/presence":
			hitPresence.Store(true)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		case "/v1/ops/events":
			hitOpsEvents.Store(true)
			http.Error(w, "internal error", http.StatusInternalServerError)
		case "/v1/inbox/stream":
			hitInbox.Store(true)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             cloudToken,
		OpsSecret:         opsSecret,
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: 20 * time.Millisecond,
		FlushInterval:     20 * time.Millisecond,
		MaxBatchSize:      1,
		QueueSize:         4,
		ReconnectInitial:  20 * time.Millisecond,
		ReconnectMax:      40 * time.Millisecond,
	}, Options{Logger: logger})

	ctx, cancel := context.WithCancel(context.Background())
	bridge.Start(ctx)
	bridge.Enqueue([]store.Event{{
		Seq:     1,
		Source:  "claude",
		Session: "s1",
		Kind:    fold.KindToolStart,
		Body:    json.RawMessage(`{"token":"` + inlineSecret + `"}`),
	}}, nil)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if hitPresence.Load() && hitOpsEvents.Load() && hitInbox.Load() {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(30 * time.Millisecond)
	cancel()
	bridge.Stop()

	logMu.Lock()
	logged := logBuf.String()
	logMu.Unlock()

	if logged == "" {
		t.Fatal("expected warning/debug log entries to be emitted during failure paths")
	}
	for _, secret := range []string{cloudToken, opsSecret, inlineSecret} {
		if strings.Contains(logged, secret) {
			t.Fatalf("secret %q leaked into logs:\n%s", secret, logged)
		}
	}
}

type syncWriter struct {
	mu *sync.Mutex
	w  io.Writer
}

func (sw *syncWriter) Write(p []byte) (int, error) {
	sw.mu.Lock()
	defer sw.mu.Unlock()
	return sw.w.Write(p)
}

func TestCloudBridgeInboundSSEIngestsSQLiteAndAcks(t *testing.T) {
	const (
		cloudToken = "fake-cloud-token-456"
		opsSecret  = "fake-ops-secret-456"
		handle     = "@builder-1"
		machineID  = "workstation-1"
	)

	st, err := store.Open(filepath.Join(t.TempDir(), "events.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	var (
		mu               sync.Mutex
		streamConnects   atomic.Int32
		seenLastEventIDs []string
		ackedPaths       []string
		ackedStatuses    []string
		ackAuthOK        = true
	)
	acksDone := make(chan struct{}, 4)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/presence":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/inbox/stream":
			if r.Header.Get("Authorization") != "Bearer "+cloudToken {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			if gotHandle := r.URL.Query().Get("handle"); gotHandle != handle {
				http.Error(w, "bad handle: "+gotHandle, http.StatusBadRequest)
				return
			}
			mu.Lock()
			seenLastEventIDs = append(seenLastEventIDs, r.Header.Get("Last-Event-ID"))
			mu.Unlock()

			attempt := streamConnects.Add(1)
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)

			if attempt == 1 {
				fmt.Fprint(w, "retry: 3000\n\n")
				fmt.Fprint(w, "id: 41\nevent: message\ndata: {\"seq\":41,\"id\":\"msg_41\",\"thread_id\":\"thr_1\",\"card_id\":\"card_1\",\"from_handle\":\"@owner\",\"to_handle\":\"@builder-1\",\"command\":\"revise\",\"body\":\"Please fix lint\",\"status\":\"unread\",\"created_at\":\"2026-11-30T12:34:56.789Z\"}\n\n")
				fmt.Fprint(w, ":ok\n\n")
				fmt.Fprint(w, "event: presence\ndata: {\"handle\":\"@reviewer\",\"status\":\"online\"}\n\n")
				fmt.Fprint(w, "event: ops\ndata: {\"events\":[]}\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				return
			}
			if attempt == 2 {
				fmt.Fprint(w, "id: 42\nevent: message\ndata: {\"seq\":42,\"id\":\"msg_42\",\"thread_id\":\"thr_1\",\"card_id\":\"card_1\",\"from_handle\":\"@reviewer\",\"to_handle\":\"@builder-1\",\"command\":null,\"body\":\"Add unit test\",\"status\":\"unread\",\"created_at\":\"2026-11-30T12:35:00.000Z\"}\n\n")
				fmt.Fprint(w, ":ok\n\n")
				if flusher != nil {
					flusher.Flush()
				}
			}
			<-r.Context().Done()

		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/v1/messages/") && strings.HasSuffix(r.URL.Path, "/ack"):
			var body struct {
				Status string `json:"status"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			if r.Header.Get("Authorization") != "Bearer "+cloudToken {
				ackAuthOK = false
			}
			ackedPaths = append(ackedPaths, r.URL.Path)
			ackedStatuses = append(ackedStatuses, body.Status)
			mu.Unlock()
			acksDone <- struct{}{}
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	cfg := Config{
		CloudURL:          ts.URL,
		Token:             cloudToken,
		OpsSecret:         opsSecret,
		Handle:            handle,
		MachineID:         machineID,
		HeartbeatInterval: time.Hour,
		FlushInterval:     time.Hour,
		ReconnectInitial:  15 * time.Millisecond,
		ReconnectMax:      30 * time.Millisecond,
	}

	bridge := New(cfg, Options{
		Ingest: func(ctx context.Context, ev store.Event) error {
			return st.InsertBatch(ctx, []store.Event{ev})
		},
		Logger: discardLogger(),
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer bridge.Stop()

	for i := 0; i < 2; i++ {
		select {
		case <-acksDone:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for ack %d", i+1)
		}
	}

	evs, err := st.QueryAfter(context.Background(), 0, 10)
	if err != nil {
		t.Fatalf("QueryAfter: %v", err)
	}
	if len(evs) != 2 {
		t.Fatalf("persisted %d events, want 2 (presence/ops frames must be ignored)", len(evs))
	}
	wantTS, _ := time.Parse(time.RFC3339Nano, "2026-11-30T12:34:56.789Z")
	if evs[0].Source != "cloud" || evs[0].Kind != fold.KindAttention || evs[0].Session != "thr_1" || evs[0].TS != wantTS.UnixMilli() {
		t.Fatalf("event 0 = %+v", evs[0])
	}
	if !strings.Contains(string(evs[0].Body), "Please fix lint") {
		t.Fatalf("event 0 body = %s", evs[0].Body)
	}
	if evs[1].Source != "cloud" || evs[1].Kind != fold.KindAttention || !strings.Contains(string(evs[1].Body), "Add unit test") {
		t.Fatalf("event 1 = %+v", evs[1])
	}

	if got := bridge.LastEventID(); got != "42" {
		t.Fatalf("LastEventID = %q, want 42", got)
	}

	mu.Lock()
	defer mu.Unlock()
	if !ackAuthOK {
		t.Fatal("ack request missing valid Bearer authorization")
	}
	if len(seenLastEventIDs) < 2 || seenLastEventIDs[0] != "" || seenLastEventIDs[1] != "41" {
		t.Fatalf("Last-Event-ID progression = %v, want [\"\" \"41\"]", seenLastEventIDs)
	}
	if len(ackedPaths) != 2 || ackedPaths[0] != "/v1/messages/msg_41/ack" || ackedPaths[1] != "/v1/messages/msg_42/ack" {
		t.Fatalf("ackedPaths = %v", ackedPaths)
	}
	if ackedStatuses[0] != "claimed" || ackedStatuses[1] != "claimed" {
		t.Fatalf("ackedStatuses = %v, want [claimed claimed]", ackedStatuses)
	}
}

func TestCloudBridgeInboundIngestFailureReconnectsAndRedelivers(t *testing.T) {
	const (
		cloudToken = "fake-cloud-token-ingest-fail"
		opsSecret  = "fake-ops-secret-ingest-fail"
		handle     = "@builder-1"
		machineID  = "workstation-1"
	)

	var (
		mu               sync.Mutex
		seenLastEventIDs []string
		ingestedIDs      []string
		ackedIDs         []string
		failNOnce        atomic.Bool
	)
	failNOnce.Store(true)

	allAcked := make(chan struct{}, 1)
	ackCount := atomic.Int32{}

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/presence":
			w.WriteHeader(http.StatusOK)

		case r.Method == http.MethodGet && r.URL.Path == "/v1/inbox/stream":
			lastID := r.Header.Get("Last-Event-ID")
			mu.Lock()
			seenLastEventIDs = append(seenLastEventIDs, lastID)
			mu.Unlock()

			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)

			frames := []struct {
				seq int
				id  string
				txt string
			}{
				{10, "msg_10", "first"},
				{11, "msg_11", "fails-once"},
				{12, "msg_12", "after-failure"},
			}
			after := 0
			if lastID != "" {
				fmt.Sscanf(lastID, "%d", &after)
			}
			for _, f := range frames {
				if f.seq <= after {
					continue
				}
				fmt.Fprintf(w, "id: %d\nevent: message\ndata: {\"seq\":%d,\"id\":\"%s\",\"thread_id\":\"thr_1\",\"from_handle\":\"@owner\",\"to_handle\":\"@builder-1\",\"body\":\"%s\"}\n\n",
					f.seq, f.seq, f.id, f.txt)
				if flusher != nil {
					flusher.Flush()
				}
			}
			<-r.Context().Done()

		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/v1/messages/") && strings.HasSuffix(r.URL.Path, "/ack"):
			msgID := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/v1/messages/"), "/ack")
			mu.Lock()
			ackedIDs = append(ackedIDs, msgID)
			mu.Unlock()
			if ackCount.Add(1) == 3 {
				select {
				case allAcked <- struct{}{}:
				default:
				}
			}
			w.WriteHeader(http.StatusOK)

		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             cloudToken,
		OpsSecret:         opsSecret,
		Handle:            handle,
		MachineID:         machineID,
		HeartbeatInterval: time.Hour,
		FlushInterval:     time.Hour,
		ReconnectInitial:  15 * time.Millisecond,
		ReconnectMax:      40 * time.Millisecond,
	}, Options{
		Ingest: func(_ context.Context, ev store.Event) error {
			var body struct {
				InboxID string `json:"inbox_id"`
			}
			_ = json.Unmarshal(ev.Body, &body)
			if body.InboxID == "msg_11" && failNOnce.CompareAndSwap(true, false) {
				return fmt.Errorf("ingest buffer full")
			}
			mu.Lock()
			ingestedIDs = append(ingestedIDs, body.InboxID)
			mu.Unlock()
			return nil
		},
		Logger: discardLogger(),
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer bridge.Stop()

	select {
	case <-allAcked:
	case <-time.After(1500 * time.Millisecond):
		mu.Lock()
		gotIngested := append([]string(nil), ingestedIDs...)
		gotAcked := append([]string(nil), ackedIDs...)
		gotLastIDs := append([]string(nil), seenLastEventIDs...)
		mu.Unlock()
		t.Fatalf("timed out waiting for all 3 messages to be acked: ingested=%v acked=%v lastEventIDs=%v curLastID=%q",
			gotIngested, gotAcked, gotLastIDs, bridge.LastEventID())
	}

	time.Sleep(50 * time.Millisecond)

	mu.Lock()
	defer mu.Unlock()
	wantOrder := []string{"msg_10", "msg_11", "msg_12"}
	if len(ingestedIDs) != len(wantOrder) {
		t.Fatalf("ingestedIDs = %v, want %v", ingestedIDs, wantOrder)
	}
	for i, w := range wantOrder {
		if ingestedIDs[i] != w {
			t.Fatalf("ingestedIDs = %v, want %v", ingestedIDs, wantOrder)
		}
	}
	if len(ackedIDs) != len(wantOrder) {
		t.Fatalf("ackedIDs = %v, want %v (each acked exactly once)", ackedIDs, wantOrder)
	}
	for i, w := range wantOrder {
		if ackedIDs[i] != w {
			t.Fatalf("ackedIDs = %v, want %v", ackedIDs, wantOrder)
		}
	}
	if len(seenLastEventIDs) < 2 || seenLastEventIDs[0] != "" || seenLastEventIDs[1] != "10" {
		t.Fatalf("seenLastEventIDs = %v, want reconnect with Last-Event-ID=10", seenLastEventIDs)
	}
	if got := bridge.LastEventID(); got != "12" {
		t.Fatalf("LastEventID = %q, want 12", got)
	}
}

func decodeOpsEnvelope(t *testing.T, raw []byte) OpsEventEnvelope {
	t.Helper()
	plain, err := gunzipBytes(raw)
	if err != nil {
		t.Fatalf("gunzip ops body: %v", err)
	}
	var env OpsEventEnvelope
	if err := json.Unmarshal(plain, &env); err != nil {
		t.Fatalf("unmarshal OpsEventEnvelope: %v", err)
	}
	return env
}

func TestCloudBridgeOutboundRetryTransient500DeliversOnce(t *testing.T) {
	var (
		mu             sync.Mutex
		attempts       int
		failedIDs      []string
		deliveredCount = make(map[string]int)
	)
	allDelivered := make(chan struct{}, 1)
	const wantTotal = 5

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/presence":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/inbox/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			<-r.Context().Done()
		case r.Method == http.MethodPost && r.URL.Path == "/v1/ops/events":
			raw, _ := io.ReadAll(r.Body)
			env := decodeOpsEnvelope(t, raw)

			mu.Lock()
			attempts++
			curAttempt := attempts
			if curAttempt <= 2 {
				if curAttempt == 1 {
					for _, ev := range env.Events {
						failedIDs = append(failedIDs, ev.ID)
					}
				}
				mu.Unlock()
				http.Error(w, "transient error", http.StatusInternalServerError)
				return
			}
			for _, ev := range env.Events {
				deliveredCount[ev.ID]++
			}
			done := len(deliveredCount) >= wantTotal
			mu.Unlock()

			w.WriteHeader(http.StatusOK)
			if done {
				select {
				case allDelivered <- struct{}{}:
				default:
				}
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             "fake-cloud-token-retry500",
		OpsSecret:         "fake-ops-secret-retry500",
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     15 * time.Millisecond,
		MaxBatchSize:      10,
		QueueSize:         32,
		ReconnectInitial:  15 * time.Millisecond,
		ReconnectMax:      40 * time.Millisecond,
	}, Options{Logger: discardLogger()})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer bridge.Stop()

	events := make([]store.Event, wantTotal)
	for i := range events {
		events[i] = store.Event{
			Seq:     int64(i + 1),
			TS:      1700000000000 + int64(i),
			Source:  "claude",
			Session: "s1",
			Kind:    fold.KindToolStart,
			Body:    json.RawMessage(fmt.Sprintf(`{"tool":"Read","idx":%d}`, i)),
		}
	}
	bridge.Enqueue(events, nil)

	select {
	case <-allDelivered:
	case <-time.After(1500 * time.Millisecond):
		mu.Lock()
		gotAttempts := attempts
		gotDelivered := fmt.Sprint(deliveredCount)
		mu.Unlock()
		t.Fatalf("timed out waiting for transient 500 retry delivery: attempts=%d delivered=%s", gotAttempts, gotDelivered)
	}

	time.Sleep(60 * time.Millisecond)

	mu.Lock()
	defer mu.Unlock()
	if attempts < 3 {
		t.Fatalf("attempts = %d, want >= 3 (2 failures + 1 success)", attempts)
	}
	if len(failedIDs) != wantTotal {
		t.Fatalf("first failed batch had %d events, want %d", len(failedIDs), wantTotal)
	}
	if len(deliveredCount) != wantTotal {
		t.Fatalf("delivered %d unique ids, want %d: %v", len(deliveredCount), wantTotal, deliveredCount)
	}
	for _, id := range failedIDs {
		if deliveredCount[id] != 1 {
			t.Fatalf("event id %q delivered %d times on 200, want exactly 1 (all=%v)", id, deliveredCount[id], deliveredCount)
		}
	}
}

func TestCloudBridgeOutboundSplitBatchRetriesFailedHalf(t *testing.T) {
	var (
		mu             sync.Mutex
		failedSecond   bool
		deliveredCount = make(map[string]int)
		postCount      int
	)
	allDelivered := make(chan struct{}, 1)
	const wantTotal = 4

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/presence":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/inbox/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			<-r.Context().Done()
		case r.Method == http.MethodPost && r.URL.Path == "/v1/ops/events":
			raw, _ := io.ReadAll(r.Body)
			env := decodeOpsEnvelope(t, raw)

			mu.Lock()
			postCount++
			n := postCount
			if n == 2 && !failedSecond {
				failedSecond = true
				mu.Unlock()
				http.Error(w, "second half failed", http.StatusInternalServerError)
				return
			}
			for _, ev := range env.Events {
				deliveredCount[ev.ID]++
			}
			done := len(deliveredCount) >= wantTotal
			mu.Unlock()

			w.WriteHeader(http.StatusOK)
			if done {
				select {
				case allDelivered <- struct{}{}:
				default:
				}
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             "fake-cloud-token-split",
		OpsSecret:         "fake-ops-secret-split",
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     15 * time.Millisecond,
		MaxBatchSize:      10,
		QueueSize:         32,
		ReconnectInitial:  15 * time.Millisecond,
		ReconnectMax:      40 * time.Millisecond,
	}, Options{Logger: discardLogger()})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer bridge.Stop()

	num := strings.Repeat("9", 90) + ","
	pad := "[" + strings.Repeat(num, 4000) + "1]"
	events := make([]store.Event, wantTotal)
	for i := range events {
		events[i] = store.Event{
			Seq:     int64(i + 1),
			TS:      1700000001000 + int64(i),
			Source:  "claude",
			Session: "s-split",
			Kind:    fold.KindToolStart,
			Body:    json.RawMessage(fmt.Sprintf(`{"tool":"Read","pad":%s}`, pad)),
		}
	}
	bridge.Enqueue(events, nil)

	select {
	case <-allDelivered:
	case <-time.After(3 * time.Second):
		mu.Lock()
		gotPosts := postCount
		gotDelivered := fmt.Sprint(deliveredCount)
		mu.Unlock()
		t.Fatalf("timed out waiting for split batch retry: posts=%d delivered=%s", gotPosts, gotDelivered)
	}

	time.Sleep(60 * time.Millisecond)

	mu.Lock()
	defer mu.Unlock()
	if !failedSecond {
		t.Fatal("expected split batch to make at least 2 requests so second half could fail")
	}
	if len(deliveredCount) != wantTotal {
		t.Fatalf("delivered %d unique events, want %d: %v", len(deliveredCount), wantTotal, deliveredCount)
	}
	for id, c := range deliveredCount {
		if c != 1 {
			t.Fatalf("event %q delivered %d times, want 1", id, c)
		}
	}
}

func TestCloudBridgeOutboundQueueBoundUnderPermanentFailure(t *testing.T) {
	var (
		logMu      sync.Mutex
		logBuf     bytes.Buffer
		failServer atomic.Bool
		postCount  atomic.Int32
		mu         sync.Mutex
		delivered  []string
	)
	failServer.Store(true)
	logger := slog.New(slog.NewTextHandler(&syncWriter{mu: &logMu, w: &logBuf}, &slog.HandlerOptions{
		Level: slog.LevelWarn,
	}))

	firstPost := make(chan struct{}, 1)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/presence":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/inbox/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			<-r.Context().Done()
		case r.Method == http.MethodPost && r.URL.Path == "/v1/ops/events":
			postCount.Add(1)
			select {
			case firstPost <- struct{}{}:
			default:
			}
			if failServer.Load() {
				http.Error(w, "permanent 500", http.StatusInternalServerError)
				return
			}
			raw, _ := io.ReadAll(r.Body)
			env := decodeOpsEnvelope(t, raw)
			mu.Lock()
			for _, ev := range env.Events {
				delivered = append(delivered, ev.ID)
			}
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	const queueCap = 6
	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             "fake-cloud-token-bound",
		OpsSecret:         "fake-ops-secret-bound",
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     15 * time.Millisecond,
		MaxBatchSize:      6,
		QueueSize:         queueCap,
		ReconnectInitial:  120 * time.Millisecond,
		ReconnectMax:      240 * time.Millisecond,
	}, Options{Logger: logger})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)

	bridge.Enqueue([]store.Event{{
		Seq:     1,
		TS:      1700000002000,
		Source:  "claude",
		Session: "s-bound",
		Kind:    fold.KindToolStart,
		Body:    json.RawMessage(`{"idx":1}`),
	}}, nil)
	select {
	case <-firstPost:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial failed POST")
	}

	for i := 2; i <= 31; i++ {
		bridge.Enqueue([]store.Event{{
			Seq:     int64(i),
			TS:      1700000002000 + int64(i),
			Source:  "claude",
			Session: "s-bound",
			Kind:    fold.KindToolStart,
			Body:    json.RawMessage(fmt.Sprintf(`{"idx":%d}`, i)),
		}}, nil)
	}
	time.Sleep(30 * time.Millisecond)

	failServer.Store(false)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(delivered)
		mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	bridge.Stop()

	mu.Lock()
	gotDelivered := append([]string(nil), delivered...)
	mu.Unlock()

	if len(gotDelivered) == 0 || len(gotDelivered) > queueCap {
		t.Fatalf("delivered %d events after recovery, want 1..%d (got=%v)", len(gotDelivered), queueCap, gotDelivered)
	}
	hasNewest := false
	for _, id := range gotDelivered {
		if strings.Contains(id, "_1_") {
			t.Fatalf("oldest event seq 1 was not dropped: %v", gotDelivered)
		}
		if strings.Contains(id, "_31_") {
			hasNewest = true
		}
	}
	if !hasNewest {
		t.Fatalf("newest event seq 31 missing from delivered %v (expected oldest-first drop)", gotDelivered)
	}

	logMu.Lock()
	logs := logBuf.String()
	logMu.Unlock()
	dropLines := 0
	for _, line := range strings.Split(strings.TrimSpace(logs), "\n") {
		if strings.Contains(line, "dropped") {
			dropLines++
		}
	}
	if dropLines != 1 {
		t.Fatalf("expected 1 rate-limited drop warning line, got %d:\n%s", dropLines, logs)
	}

	var permPosts atomic.Int32
	var permDown atomic.Bool
	permDown.Store(true)
	permDelivered := make(chan struct{}, 1)
	permServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/ops/events" {
			permPosts.Add(1)
			if permDown.Load() {
				http.Error(w, "down for now", http.StatusInternalServerError)
				return
			}
			select {
			case permDelivered <- struct{}{}:
			default:
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		if r.URL.Path == "/v1/inbox/stream" {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			<-r.Context().Done()
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer permServer.Close()

	bridge2 := New(Config{
		CloudURL:          permServer.URL,
		Token:             "fake-cloud-token-perm",
		OpsSecret:         "fake-ops-secret-perm",
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     10 * time.Millisecond,
		MaxBatchSize:      4,
		QueueSize:         8,
		ReconnectInitial:  10 * time.Millisecond,
		ReconnectMax:      15 * time.Millisecond,
	}, Options{Logger: discardLogger()})
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	bridge2.Start(ctx2)
	bridge2.Enqueue([]store.Event{{Seq: 99, TS: 1700000003000, Source: "claude", Session: "s-perm", Kind: fold.KindToolStart, Body: json.RawMessage(`{}`)}}, nil)
	outageDeadline := time.Now().Add(5 * time.Second)
	for permPosts.Load() <= int32(defaultMaxRetryAttempts)+2 && time.Now().Before(outageDeadline) {
		time.Sleep(10 * time.Millisecond)
	}
	permDown.Store(false)
	select {
	case <-permDelivered:
	case <-time.After(2 * time.Second):
		t.Fatalf("event was dropped during the 500 outage after %d attempts", permPosts.Load())
	}
	bridge2.Stop()
}

func TestCloudBridgeOutboundPermanent400DoesNotLoop(t *testing.T) {
	t.Run("400_dropped_once_no_retry_loop", func(t *testing.T) {
		var (
			logMu       sync.Mutex
			logBuf      bytes.Buffer
			posts       atomic.Int32
			return400   atomic.Bool
			goodArrived = make(chan struct{}, 1)
		)
		return400.Store(true)
		logger := slog.New(slog.NewTextHandler(&syncWriter{mu: &logMu, w: &logBuf}, &slog.HandlerOptions{
			Level: slog.LevelWarn,
		}))

		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/ops/events":
				posts.Add(1)
				if return400.Load() {
					http.Error(w, "bad request", http.StatusBadRequest)
					return
				}
				w.WriteHeader(http.StatusOK)
				select {
				case goodArrived <- struct{}{}:
				default:
				}
			case "/v1/inbox/stream":
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				<-r.Context().Done()
			default:
				w.WriteHeader(http.StatusOK)
			}
		}))
		defer ts.Close()

		bridge := New(Config{
			CloudURL:          ts.URL,
			Token:             "fake-cloud-token-400",
			OpsSecret:         "fake-ops-secret-400",
			Handle:            "@builder-1",
			MachineID:         "workstation-1",
			HeartbeatInterval: time.Hour,
			FlushInterval:     15 * time.Millisecond,
			MaxBatchSize:      10,
			QueueSize:         16,
			ReconnectInitial:  15 * time.Millisecond,
			ReconnectMax:      30 * time.Millisecond,
		}, Options{Logger: logger})

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		bridge.Start(ctx)
		defer bridge.Stop()

		bridge.Enqueue([]store.Event{
			{Seq: 1, TS: 1700000004000, Source: "claude", Session: "s400", Kind: fold.KindToolStart, Body: json.RawMessage(`{}`)},
			{Seq: 2, TS: 1700000004001, Source: "claude", Session: "s400", Kind: fold.KindToolEnd, Body: json.RawMessage(`{}`)},
			{Seq: 3, TS: 1700000004002, Source: "claude", Session: "s400", Kind: fold.KindTurnEnd, Body: json.RawMessage(`{}`)},
		}, nil)

		time.Sleep(150 * time.Millisecond)
		if got := posts.Load(); got != 1 {
			t.Fatalf("POST /v1/ops/events count for 400 batch = %d, want exactly 1 (must not loop)", got)
		}

		logMu.Lock()
		logs := logBuf.String()
		logMu.Unlock()
		if !strings.Contains(logs, "dropped=3") {
			t.Fatalf("expected counted drop warning with dropped=3 in logs:\n%s", logs)
		}

		return400.Store(false)
		bridge.Enqueue([]store.Event{
			{Seq: 4, TS: 1700000004003, Source: "claude", Session: "s400", Kind: fold.KindSessionStart, Body: json.RawMessage(`{}`)},
		}, nil)
		select {
		case <-goodArrived:
		case <-time.After(1500 * time.Millisecond):
			t.Fatal("subsequent valid event was not delivered after 400 drop")
		}
	})

	t.Run("413_splits_batch_and_drops_single_oversized", func(t *testing.T) {
		var (
			mu          sync.Mutex
			delivered   = make(map[string]int)
			singlePosts atomic.Int32
			rejectAll   atomic.Bool
		)
		bothDelivered := make(chan struct{}, 1)

		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/ops/events":
				raw, _ := io.ReadAll(r.Body)
				env := decodeOpsEnvelope(t, raw)
				if rejectAll.Load() {
					singlePosts.Add(1)
					http.Error(w, "too large", http.StatusRequestEntityTooLarge)
					return
				}
				if len(env.Events) > 1 {
					http.Error(w, "payload too large", http.StatusRequestEntityTooLarge)
					return
				}
				mu.Lock()
				for _, ev := range env.Events {
					delivered[ev.ID]++
				}
				done := len(delivered) >= 2
				mu.Unlock()
				w.WriteHeader(http.StatusOK)
				if done {
					select {
					case bothDelivered <- struct{}{}:
					default:
					}
				}
			case "/v1/inbox/stream":
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				<-r.Context().Done()
			default:
				w.WriteHeader(http.StatusOK)
			}
		}))
		defer ts.Close()

		bridge := New(Config{
			CloudURL:          ts.URL,
			Token:             "fake-cloud-token-413",
			OpsSecret:         "fake-ops-secret-413",
			Handle:            "@builder-1",
			MachineID:         "workstation-1",
			HeartbeatInterval: time.Hour,
			FlushInterval:     15 * time.Millisecond,
			MaxBatchSize:      10,
			QueueSize:         16,
			ReconnectInitial:  15 * time.Millisecond,
			ReconnectMax:      30 * time.Millisecond,
		}, Options{Logger: discardLogger()})

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		bridge.Start(ctx)
		defer bridge.Stop()

		bridge.Enqueue([]store.Event{
			{Seq: 1, TS: 1700000005000, Source: "claude", Session: "s413", Kind: fold.KindToolStart, Body: json.RawMessage(`{}`)},
			{Seq: 2, TS: 1700000005001, Source: "claude", Session: "s413", Kind: fold.KindToolEnd, Body: json.RawMessage(`{}`)},
		}, nil)
		select {
		case <-bothDelivered:
		case <-time.After(1500 * time.Millisecond):
			t.Fatal("timed out waiting for 413 split batch to deliver both events")
		}

		rejectAll.Store(true)
		bridge.Enqueue([]store.Event{
			{Seq: 3, TS: 1700000005002, Source: "claude", Session: "s413", Kind: fold.KindToolStart, Body: json.RawMessage(`{}`)},
		}, nil)
		time.Sleep(150 * time.Millisecond)
		if got := singlePosts.Load(); got != 1 {
			t.Fatalf("single-event 413 attempts = %d, want 1 (must not loop)", got)
		}
	})
}

func TestCloudBridgeOutbound401RetriesThenSucceeds(t *testing.T) {
	var (
		posts     atomic.Int32
		delivered atomic.Int32
		return401 atomic.Bool
		done      = make(chan struct{}, 4)
	)
	return401.Store(true)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ops/events":
			posts.Add(1)
			if return401.Load() {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			w.WriteHeader(http.StatusOK)
			if delivered.Add(1) == 1 {
				select {
				case done <- struct{}{}:
				default:
				}
			}
		case "/v1/inbox/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			<-r.Context().Done()
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer ts.Close()

	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             "fake-cloud-token-401",
		OpsSecret:         "fake-ops-secret-401",
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     15 * time.Millisecond,
		MaxBatchSize:      10,
		QueueSize:         16,
		MaxRetryAttempts:  10,
		ReconnectInitial:  30 * time.Millisecond,
		ReconnectMax:      60 * time.Millisecond,
	}, Options{Logger: discardLogger()})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer bridge.Stop()

	bridge.Enqueue([]store.Event{
		{Seq: 1, TS: 1700000005000, Source: "claude", Session: "s401", Kind: fold.KindToolStart, Body: json.RawMessage(`{}`)},
	}, nil)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if posts.Load() >= 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got := posts.Load(); got < 2 {
		t.Fatalf("POST /v1/ops/events count for 401 = %d, want >=2 (must retry, not treat as permanent)", got)
	}
	if delivered.Load() != 0 {
		t.Fatalf("event delivered before auth recovered, want retrying state")
	}

	return401.Store(false)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatalf("event not delivered after 401 recovered (posts=%d)", posts.Load())
	}
}

func TestCloudBridgeInboundTruncatedEventDoesNotAdvanceCursor(t *testing.T) {
	big := strings.Repeat("a", 4<<20+128)
	sse := "id: 42\n" +
		"event: message\n" +
		"data: {\"type\":\"message\",\"text\":\"" + big + "\"}\n\n"

	var (
		mu      sync.Mutex
		lastIDs []string
		conns   atomic.Int32
	)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/inbox/stream" {
			http.NotFound(w, r)
			return
		}
		conns.Add(1)
		mu.Lock()
		lastIDs = append(lastIDs, r.Header.Get("Last-Event-ID"))
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = fmt.Fprint(w, sse)
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		<-r.Context().Done()
	}))
	defer ts.Close()

	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             "fake-cloud-token-trunc",
		OpsSecret:         "fake-ops-secret-trunc",
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     time.Hour,
		ReconnectInitial:  10 * time.Millisecond,
		ReconnectMax:      20 * time.Millisecond,
	}, Options{Logger: discardLogger()})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if conns.Load() >= 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	bridge.Stop()

	if got := bridge.LastEventID(); got != "" {
		t.Fatalf("LastEventID = %q, want empty (truncated event must not advance cursor)", got)
	}

	mu.Lock()
	ids := append([]string(nil), lastIDs...)
	mu.Unlock()
	if len(ids) < 2 {
		t.Fatalf("expected reconnect after truncated stream, got %d connections", len(ids))
	}
	if ids[1] != "" {
		t.Fatalf("reconnect sent Last-Event-ID=%q, want empty", ids[1])
	}
}

func TestCloudBridgeInboundEOFTruncatedEventDoesNotAdvanceCursor(t *testing.T) {
	sse := "id: 99\nevent: message\ndata: {\"type\":\"message\",\"text\":\"hel"

	var (
		mu      sync.Mutex
		lastIDs []string
		conns   atomic.Int32
	)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/inbox/stream" {
			http.NotFound(w, r)
			return
		}
		conns.Add(1)
		mu.Lock()
		lastIDs = append(lastIDs, r.Header.Get("Last-Event-ID"))
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, sse)
	}))
	defer ts.Close()

	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             "fake-cloud-token-trunc-eof",
		OpsSecret:         "fake-ops-secret-trunc-eof",
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     time.Hour,
		ReconnectInitial:  10 * time.Millisecond,
		ReconnectMax:      20 * time.Millisecond,
	}, Options{Logger: discardLogger()})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if conns.Load() >= 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	bridge.Stop()

	if got := bridge.LastEventID(); got != "" {
		t.Fatalf("LastEventID = %q, want empty (truncated EOF event must not advance cursor)", got)
	}

	mu.Lock()
	ids := append([]string(nil), lastIDs...)
	mu.Unlock()
	if len(ids) < 2 {
		t.Fatalf("expected reconnect after truncated stream, got %d connections", len(ids))
	}
	if ids[1] != "" {
		t.Fatalf("reconnect sent Last-Event-ID=%q, want empty", ids[1])
	}
}
