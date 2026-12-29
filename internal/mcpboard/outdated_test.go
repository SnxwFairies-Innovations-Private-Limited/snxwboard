package mcpboard

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestOlderDaemonMissingRouteIsExplained(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, `{"ok":true,"version":"v0.0.9"}`)
	})
	mux.Handle("GET /", http.NotFoundHandler())
	server := httptest.NewServer(mux)
	defer server.Close()
	backend := NewHTTPBackend(strings.TrimPrefix(server.URL, "http://"), "token")

	_, getErr := backend.ListHandoffs(context.Background(), "", "", 0)
	_, postErr := backend.CreateHandoff(context.Background(), CreateHandoffRequest{Repo: "r", Title: "t"})
	for name, err := range map[string]error{"get": getErr, "post": postErr} {
		if err == nil || !strings.Contains(err.Error(), "older than this CLI") || !strings.Contains(err.Error(), "version v0.0.9") {
			t.Fatalf("%s: err = %v", name, err)
		}
	}
}

func TestMissingRecordKeepsDaemonMessage(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		io.WriteString(w, `{"error":"handoff not found"}`)
	}))
	defer server.Close()
	backend := NewHTTPBackend(strings.TrimPrefix(server.URL, "http://"), "token")
	_, err := backend.PickupHandoff(context.Background(), PickupHandoffRequest{ID: "nope", Agent: "a"})
	if err == nil || !strings.Contains(err.Error(), "handoff not found") || strings.Contains(err.Error(), "older") {
		t.Fatalf("err = %v", err)
	}
}
