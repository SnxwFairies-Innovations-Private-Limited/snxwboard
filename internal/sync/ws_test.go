package cloudsync

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/snxwfairies/snxwboard/internal/store"
)

func TestCloudBridgeInboundWebSocketAuthPingFramesAndAck(t *testing.T) {
	const (
		cloudToken = "snxd_ws_device_token_0123456789"
		handle     = "@builder-1"
	)
	originalPing := wsPingInterval
	wsPingInterval = 20 * time.Millisecond
	defer func() { wsPingInterval = originalPing }()

	var (
		mu          sync.Mutex
		authHeader  string
		gotHandle   string
		lastEventID string
		pingSeen    atomic.Bool
		acked       = make(chan string, 1)
		ingested    = make(chan json.RawMessage, 1)
	)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/inbox/ws":
			mu.Lock()
			authHeader = r.Header.Get("Authorization")
			gotHandle = r.URL.Query().Get("handle")
			lastEventID = r.URL.Query().Get("lastEventId")
			mu.Unlock()
			if r.Header.Get("Authorization") != "Bearer "+cloudToken {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			conn, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			defer conn.CloseNow()
			go func() {
				for {
					typ, data, err := conn.Read(r.Context())
					if err != nil {
						return
					}
					if typ == websocket.MessageText && string(data) == "ping" {
						pingSeen.Store(true)
						_ = conn.Write(r.Context(), websocket.MessageText, []byte("pong"))
						_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"event":"ready","replayed_through":7}`))
						_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"event":"message","id":42,"data":{"id":"msg_42","seq":42,"from_handle":"@owner","to_handle":"@builder-1","body":"hello-ws"}}`))
						return
					}
				}
			}()
			<-r.Context().Done()
		case r.Method == http.MethodPost && r.URL.Path == "/v1/messages/msg_42/ack":
			if r.Header.Get("Authorization") != "Bearer "+cloudToken {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			select {
			case acked <- "ok":
			default:
			}
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/presence":
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             cloudToken,
		OpsSecret:         "fake-ws-ops-secret",
		Handle:            handle,
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     time.Hour,
		ReconnectInitial:  10 * time.Millisecond,
		ReconnectMax:      20 * time.Millisecond,
	}, Options{
		Ingest: func(_ context.Context, ev store.Event) error {
			select {
			case ingested <- ev.Body:
			default:
			}
			return nil
		},
		Logger: discardLogger(),
	})
	bridge.setLastEventID("7")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer bridge.Stop()

	select {
	case body := <-ingested:
		if !containsBytes(body, []byte("hello-ws")) {
			t.Fatalf("ingested body = %s", body)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for WebSocket message ingest")
	}
	select {
	case <-acked:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for message ack")
	}
	deadline := time.Now().Add(time.Second)
	for !pingSeen.Load() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if !pingSeen.Load() {
		t.Fatal("client did not send a text ping frame")
	}
	lastIDDeadline := time.Now().Add(time.Second)
	for bridge.LastEventID() != "42" && time.Now().Before(lastIDDeadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := bridge.LastEventID(); got != "42" {
		t.Fatalf("LastEventID = %q, want 42", got)
	}
	mu.Lock()
	defer mu.Unlock()
	if authHeader != "Bearer "+cloudToken {
		t.Fatalf("Authorization = %q", authHeader)
	}
	if gotHandle != handle {
		t.Fatalf("handle = %q, want %q", gotHandle, handle)
	}
	if lastEventID != "7" {
		t.Fatalf("lastEventId = %q, want 7", lastEventID)
	}
}

func TestCloudBridgeDoesNotFallbackOnWebSocketServerError(t *testing.T) {
	var wsCalls, streamCalls atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/inbox/ws":
			wsCalls.Add(1)
			http.Error(w, "boom", http.StatusInternalServerError)
		case "/v1/inbox/stream":
			streamCalls.Add(1)
			http.Error(w, "should not fall back", http.StatusInternalServerError)
		case "/v1/presence":
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()
	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             "snxd_ws_error_token",
		OpsSecret:         "fake-ws-error-secret",
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     time.Hour,
		ReconnectInitial:  5 * time.Millisecond,
		ReconnectMax:      10 * time.Millisecond,
	}, Options{Logger: discardLogger()})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	deadline := time.Now().Add(2 * time.Second)
	for wsCalls.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	bridge.Stop()
	if wsCalls.Load() < 2 {
		t.Fatalf("expected WebSocket retries, got %d", wsCalls.Load())
	}
	if streamCalls.Load() != 0 {
		t.Fatalf("unexpected SSE fallback on HTTP 500: %d", streamCalls.Load())
	}
}

func TestCloudBridgeSendsDeviceBearerOnOpsEventsOnlyForSnxdToken(t *testing.T) {
	cases := []struct {
		name     string
		token    string
		wantAuth string
	}{
		{name: "device", token: "snxd_device_token", wantAuth: "Bearer snxd_device_token"},
		{name: "legacy", token: "legacy-agent-token", wantAuth: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := make(chan string, 1)
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/ops/events":
					select {
					case got <- r.Header.Get("Authorization"):
					default:
					}
					w.WriteHeader(http.StatusOK)
				case "/v1/presence":
					w.WriteHeader(http.StatusOK)
				case "/v1/inbox/ws", "/v1/inbox/stream":
					http.NotFound(w, r)
				default:
					http.NotFound(w, r)
				}
			}))
			defer ts.Close()
			bridge := New(Config{
				CloudURL:          ts.URL,
				Token:             tc.token,
				OpsSecret:         "fake-ops-secret-bearer",
				Handle:            "@builder-1",
				MachineID:         "workstation-1",
				HeartbeatInterval: time.Hour,
				FlushInterval:     10 * time.Millisecond,
				MaxBatchSize:      10,
				QueueSize:         8,
				ReconnectInitial:  time.Hour,
				ReconnectMax:      time.Hour,
			}, Options{Logger: discardLogger()})
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			bridge.Start(ctx)
			defer bridge.Stop()
			bridge.Enqueue([]store.Event{{Seq: 1, Kind: "tool.start", Source: "claude", Body: json.RawMessage(`{"ok":true}`)}}, nil)
			select {
			case auth := <-got:
				if auth != tc.wantAuth {
					t.Fatalf("Authorization = %q, want %q", auth, tc.wantAuth)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("timed out waiting for ops event")
			}
		})
	}
}

func containsBytes(haystack, needle []byte) bool {
	if len(needle) == 0 {
		return true
	}
	for i := 0; i+len(needle) <= len(haystack); i++ {
		match := true
		for j := range needle {
			if haystack[i+j] != needle[j] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}

func TestCloudBridgeRetriesWebSocketAfterSSEFallbackEnds(t *testing.T) {
	var wsCalls, streamCalls atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/inbox/ws":
			if wsCalls.Add(1) == 1 {
				http.Error(w, "websocket unsupported", http.StatusNotFound)
				return
			}
			conn, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			defer conn.CloseNow()
			_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"event":"ready","replayed_through":0}`))
			<-r.Context().Done()
		case "/v1/inbox/stream":
			streamCalls.Add(1)
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(":ok\n\n"))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
		case "/v1/presence":
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()
	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             "snxd_ws_retry_token_0123456789",
		OpsSecret:         "fake-ws-retry-secret",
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
	deadline := time.Now().Add(3 * time.Second)
	for (wsCalls.Load() < 2 || streamCalls.Load() < 1) && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	bridge.Stop()
	if wsCalls.Load() < 2 {
		t.Fatalf("expected WebSocket retry after SSE fallback, wsCalls=%d", wsCalls.Load())
	}
	if streamCalls.Load() < 1 {
		t.Fatalf("expected one SSE fallback session, streamCalls=%d", streamCalls.Load())
	}
}
