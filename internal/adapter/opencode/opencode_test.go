package opencode

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/snxwfairies/snxwboard/internal/fold"
	"github.com/snxwfairies/snxwboard/internal/store"
)

func TestTranslateOpenCodeEvents(t *testing.T) {
	cases := []struct {
		name        string
		payload     string
		wantKind    string
		wantSession string
		wantSkip    bool
	}{
		{
			name:        "session.created",
			payload:     `{"type":"session.created","properties":{"info":{"id":"oc-1","title":"Fix tests","directory":"/repo/app"}}}`,
			wantKind:    fold.KindSessionStart,
			wantSession: "oc-1",
		},
		{
			name:        "session.updated",
			payload:     `{"type":"session.updated","properties":{"info":{"id":"oc-1","title":"Fix tests (v2)","directory":"/repo/app"}}}`,
			wantKind:    fold.KindSessionUpdate,
			wantSession: "oc-1",
		},
		{
			name:        "tool running",
			payload:     `{"type":"message.part.updated","properties":{"part":{"type":"tool","sessionID":"oc-1","tool":"bash","callID":"c1","state":{"status":"running"}}}}`,
			wantKind:    fold.KindToolStart,
			wantSession: "oc-1",
		},
		{
			name:        "tool completed",
			payload:     `{"type":"message.part.updated","properties":{"part":{"type":"tool","sessionID":"oc-1","tool":"bash","callID":"c1","state":{"status":"completed"}}}}`,
			wantKind:    fold.KindToolEnd,
			wantSession: "oc-1",
		},
		{
			name:        "permission asked",
			payload:     `{"type":"permission.asked","properties":{"sessionID":"oc-1","title":"Run shell","tool":"bash"}}`,
			wantKind:    fold.KindAttention,
			wantSession: "oc-1",
		},
		{
			name:        "session idle",
			payload:     `{"type":"session.idle","properties":{"sessionID":"oc-1"}}`,
			wantKind:    fold.KindTurnEnd,
			wantSession: "oc-1",
		},
		{
			name:        "session error",
			payload:     `{"type":"session.error","properties":{"sessionID":"oc-1","error":"rate limited"}}`,
			wantKind:    fold.KindError,
			wantSession: "oc-1",
		},
		{
			name:        "session deleted",
			payload:     `{"type":"session.deleted","properties":{"info":{"id":"oc-1"}}}`,
			wantKind:    fold.KindSessionEnd,
			wantSession: "oc-1",
		},
		{
			name:     "server heartbeat skipped",
			payload:  `{"type":"server.heartbeat","properties":{}}`,
			wantSkip: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ev, err := Translate([]byte(tc.payload))
			if tc.wantSkip {
				if !errors.Is(err, ErrSkip) {
					t.Fatalf("err = %v, want ErrSkip", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("Translate: %v", err)
			}
			if ev.Kind != tc.wantKind {
				t.Errorf("Kind = %q, want %q", ev.Kind, tc.wantKind)
			}
			if ev.Session != tc.wantSession {
				t.Errorf("Session = %q, want %q", ev.Session, tc.wantSession)
			}
		})
	}
}

func TestSubscriberStreamsAndRedacts(t *testing.T) {
	received := make(chan store.Event, 4)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/event" {
			http.NotFound(w, r)
			return
		}
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no flusher", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)

		fmt.Fprint(w, ": heartbeat\n\n")
		fmt.Fprint(w, "data: {\"type\":\"session.created\",\"properties\":{\"info\":{\"id\":\"oc-42\",\"title\":\"Deploy with sk-123456789012345678901234\"}}}\n\n")
		fmt.Fprint(w, "data: {\"type\":\"session.idle\",\"properties\":{\"sessionID\":\"oc-42\"}}\n\n")
		flusher.Flush()
		<-r.Context().Done()
	}))
	defer ts.Close()

	sub := NewSubscriber(Options{
		URL: ts.URL,
		OnEvent: func(ev store.Event) {
			received <- ev
		},
		Logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
		InitialBackoff: 10 * time.Millisecond,
		MaxBackoff:     50 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sub.Start(ctx)
	defer sub.Stop()

	var got []store.Event
	deadline := time.After(5 * time.Second)
	for len(got) < 2 {
		select {
		case ev := <-received:
			got = append(got, ev)
		case <-deadline:
			t.Fatalf("timed out waiting for 2 events, got %d", len(got))
		}
	}

	if got[0].Source != Source || got[0].Kind != fold.KindSessionStart || got[0].Session != "oc-42" {
		t.Fatalf("event 0 = %+v", got[0])
	}
	if strings.Contains(string(got[0].Body), "sk-123456789012345678901234") {
		t.Fatalf("secret leaked in event body: %s", got[0].Body)
	}
	if !strings.Contains(string(got[0].Body), "[redacted]") {
		t.Fatalf("expected [redacted] marker in body: %s", got[0].Body)
	}
	if got[1].Kind != fold.KindTurnEnd || got[1].Session != "oc-42" {
		t.Fatalf("event 1 = %+v", got[1])
	}
}

func TestSubscriberReconnectsWithBackoffAndFeedsFolder(t *testing.T) {
	var attempts atomic.Int32
	received := make(chan store.Event, 4)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := attempts.Add(1)
		if n <= 2 {
			http.Error(w, "temporarily unavailable", http.StatusServiceUnavailable)
			return
		}
		if r.Header.Get("Authorization") != "Bearer test-pass" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		if n == 3 {
			// Stream one event and disconnect to prove reconnect after a live drop.
			fmt.Fprint(w, "data: {\"type\":\"session.created\",\"properties\":{\"info\":{\"id\":\"oc-rec\",\"title\":\"Build\"}}}\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			return
		}
		fmt.Fprint(w, "data: {\"type\":\"permission.asked\",\"properties\":{\"sessionID\":\"oc-rec\",\"tool\":\"bash\"}}\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		<-r.Context().Done()
	}))
	defer ts.Close()

	sub := NewSubscriber(Options{
		URL:            ts.URL,
		Password:       "test-pass",
		OnEvent:        func(ev store.Event) { received <- ev },
		Logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
		InitialBackoff: 10 * time.Millisecond,
		MaxBackoff:     40 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sub.Start(ctx)
	defer sub.Stop()

	folder := fold.New()
	deadline := time.After(5 * time.Second)
	for i := 0; i < 2; i++ {
		select {
		case ev := <-received:
			folder.Apply(ev)
		case <-deadline:
			t.Fatalf("timed out waiting for event %d (attempts=%d)", i+1, attempts.Load())
		}
	}

	sess, ok := folder.Get("oc-rec")
	if !ok {
		t.Fatal("expected oc-rec in fold engine")
	}
	if sess.Status != fold.StatusWaiting || sess.Source != Source {
		t.Fatalf("folded session = %+v, want status=waiting_for_you source=opencode", sess)
	}
	if attempts.Load() < 4 {
		t.Fatalf("attempts = %d, want >= 4", attempts.Load())
	}
}

func TestSessionUpdatedDoesNotResetFoldStateMidTurn(t *testing.T) {
	raws := []string{
		`{"type":"session.created","properties":{"info":{"id":"oc-mid","title":"Initial","directory":"/repo/app"}}}`,
		`{"type":"tool.execute.before","properties":{"sessionID":"oc-mid","tool":"bash","callID":"c1"}}`,
		`{"type":"permission.asked","properties":{"sessionID":"oc-mid","tool":"bash","title":"Allow shell"}}`,
		`{"type":"session.updated","properties":{"info":{"id":"oc-mid","title":"Updated mid-turn","model":"default"}}}`,
	}

	folder := fold.New()
	for i, raw := range raws {
		ev, err := Translate([]byte(raw))
		if err != nil {
			t.Fatalf("step %d Translate: %v", i, err)
		}
		body, _ := json.Marshal(ev.Body)
		folder.Apply(store.Event{
			Seq:     int64(i + 1),
			TS:      int64(1000 + i),
			Source:  Source,
			Session: ev.Session,
			Kind:    ev.Kind,
			Body:    body,
		})
	}

	sess, ok := folder.Get("oc-mid")
	if !ok {
		t.Fatal("missing oc-mid session")
	}
	if sess.Status != fold.StatusWaiting {
		t.Fatalf("status = %q after session.updated mid-turn, want %q", sess.Status, fold.StatusWaiting)
	}
	if sess.Tool != "bash" {
		t.Fatalf("tool = %q after session.updated mid-turn, want bash", sess.Tool)
	}
	if sess.Title != "Updated mid-turn" || sess.Model != "default" {
		t.Fatalf("metadata not updated: %+v", sess)
	}

	// Also verify session.updated after session.idle does not flip idle back to running.
	for i, raw := range []string{
		`{"type":"session.idle","properties":{"sessionID":"oc-mid"}}`,
		`{"type":"session.updated","properties":{"info":{"id":"oc-mid","title":"Idle title"}}}`,
	} {
		ev, err := Translate([]byte(raw))
		if err != nil {
			t.Fatalf("idle step %d Translate: %v", i, err)
		}
		body, _ := json.Marshal(ev.Body)
		folder.Apply(store.Event{
			Seq:     int64(10 + i),
			TS:      int64(2000 + i),
			Source:  Source,
			Session: ev.Session,
			Kind:    ev.Kind,
			Body:    body,
		})
	}
	sess, _ = folder.Get("oc-mid")
	if sess.Status != fold.StatusIdle || sess.Title != "Idle title" {
		t.Fatalf("after idle session.updated = %+v, want status=idle title='Idle title'", sess)
	}
}
