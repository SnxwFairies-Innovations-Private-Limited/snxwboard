package cloudsync

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/snxwfairies/snxwboard/internal/store"
)

func TestCloudBridge429DoesNotConsumeRetryAttempts(t *testing.T) {
	var posts atomic.Int32
	delivered := make(chan struct{}, 1)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ops/events":
			if posts.Add(1) <= 2 {
				w.Header().Set("Retry-After", "0")
				http.Error(w, "slow down", http.StatusTooManyRequests)
				return
			}
			w.WriteHeader(http.StatusOK)
			select {
			case delivered <- struct{}{}:
			default:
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
		Token:             "snxd_quota_test_token",
		OpsSecret:         "fake-quota-test-secret",
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     10 * time.Millisecond,
		MaxBatchSize:      10,
		QueueSize:         8,
		MaxRetryAttempts:  1,
		ReconnectInitial:  15 * time.Millisecond,
		ReconnectMax:      30 * time.Millisecond,
	}, Options{Logger: discardLogger()})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer bridge.Stop()
	bridge.Enqueue([]store.Event{{Seq: 1, Source: "claude", Kind: "tool.start", Body: json.RawMessage(`{}`)}}, nil)
	select {
	case <-delivered:
	case <-time.After(3 * time.Second):
		t.Fatalf("event was dropped after 429; posts=%d", posts.Load())
	}
	if posts.Load() < 3 {
		t.Fatalf("posts = %d, want at least 3", posts.Load())
	}
}
