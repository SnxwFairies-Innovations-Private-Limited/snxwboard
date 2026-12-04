// Package opencode turns OpenCode SSE events (from `opencode serve` GET /event)
// into snxw events and runs a non-blocking background SSE subscriber feeding
// the daemon fold engine.
package opencode

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/snxwfairies/snxwboard/internal/fold"
	"github.com/snxwfairies/snxwboard/internal/redact"
	"github.com/snxwfairies/snxwboard/internal/store"
)

// Source is the event source for OpenCode sessions.
const Source = "opencode"

const (
	clip                  = 280
	defaultInitialBackoff = 500 * time.Millisecond
	defaultMaxBackoff     = 30 * time.Second
)

// ErrSkip means the SSE payload is valid but carries nothing worth storing.
var ErrSkip = errors.New("skip")

// Event is the translated adapter output before redaction and storage.
type Event struct {
	Session string
	Cwd     string
	Kind    string
	Body    map[string]any
}

type sseEnvelope struct {
	Type       string          `json:"type"`
	Directory  string          `json:"directory"`
	Properties json.RawMessage `json:"properties"`
}

// Translate maps one OpenCode `GET /event` JSON payload into a generic snxw
// event suitable for the daemon fold engine.
func Translate(raw []byte) (Event, error) {
	var env sseEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return Event{}, err
	}
	if env.Type == "" {
		return Event{}, errors.New("event type required")
	}

	var props map[string]any
	if len(env.Properties) > 0 {
		_ = json.Unmarshal(env.Properties, &props)
	}
	if props == nil {
		props = map[string]any{}
	}

	ev := Event{
		Session: extractSessionID(props),
		Cwd:     firstString(strField(props, "directory"), nestedStr(props, "info", "directory"), env.Directory),
		Body:    map[string]any{},
	}
	put := func(k, v string) {
		if v != "" {
			ev.Body[k] = clipText(v)
		}
	}
	put("cwd", ev.Cwd)

	switch env.Type {
	case "session.created":
		ev.Kind = fold.KindSessionStart
		put("title", firstString(nestedStr(props, "info", "title"), strField(props, "title")))
		put("model", firstString(nestedStr(props, "info", "model"), strField(props, "model")))
	case "session.updated":
		ev.Kind = fold.KindSessionUpdate
		put("title", firstString(nestedStr(props, "info", "title"), strField(props, "title")))
		put("model", firstString(nestedStr(props, "info", "model"), strField(props, "model")))
	case "session.idle":
		ev.Kind = fold.KindTurnEnd
	case "session.status":
		status := strField(props, "status")
		if status == "" {
			status = nestedStr(props, "status", "type")
		}
		switch status {
		case "busy", "running":
			ev.Kind = fold.KindPromptSubmit
		case "idle":
			ev.Kind = fold.KindTurnEnd
		case "retry":
			ev.Kind = fold.KindAttention
			put("reason", "retry")
			put("message", nestedStr(props, "status", "message"))
		default:
			return Event{}, ErrSkip
		}
	case "session.error":
		ev.Kind = fold.KindError
		put("error", firstString(strField(props, "error"), nestedStr(props, "error", "message"), nestedStr(props, "error", "name")))
	case "session.deleted":
		ev.Kind = fold.KindSessionEnd
	case "permission.updated", "permission.asked":
		ev.Kind = fold.KindAttention
		ev.Body["reason"] = "permission"
		put("title", strField(props, "title"))
		put("message", firstString(strField(props, "message"), strField(props, "pattern")))
		put("tool", firstString(strField(props, "tool"), strField(props, "type")))
	case "message.part.updated":
		part, _ := props["part"].(map[string]any)
		if part == nil || strField(part, "type") != "tool" {
			return Event{}, ErrSkip
		}
		if ev.Session == "" {
			ev.Session = firstString(strField(part, "sessionID"), strField(part, "session_id"))
		}
		toolName := firstString(strField(part, "tool"), strField(part, "name"))
		callID := firstString(strField(part, "callID"), strField(part, "id"))
		stateObj, _ := part["state"].(map[string]any)
		status := firstString(strField(stateObj, "status"), strField(part, "status"))
		switch status {
		case "running", "pending":
			ev.Kind = fold.KindToolStart
			put("tool", toolName)
			put("id", callID)
		case "completed":
			ev.Kind = fold.KindToolEnd
			put("tool", toolName)
			put("id", callID)
			ev.Body["ok"] = true
		case "error":
			ev.Kind = fold.KindToolEnd
			put("tool", toolName)
			put("id", callID)
			put("error", strField(stateObj, "error"))
			ev.Body["ok"] = false
		default:
			return Event{}, ErrSkip
		}
	case "tool.execute.before":
		ev.Kind = fold.KindToolStart
		put("tool", firstString(strField(props, "tool"), strField(props, "name")))
		put("id", firstString(strField(props, "callID"), strField(props, "id")))
	case "tool.execute.after":
		ev.Kind = fold.KindToolEnd
		put("tool", firstString(strField(props, "tool"), strField(props, "name")))
		put("id", firstString(strField(props, "callID"), strField(props, "id")))
		if errMsg := strField(props, "error"); errMsg != "" {
			put("error", errMsg)
			ev.Body["ok"] = false
		} else {
			ev.Body["ok"] = true
		}
	default:
		return Event{}, ErrSkip
	}

	if ev.Session == "" {
		ev.Session = Source
	}
	return ev, nil
}

// Options configures a non-blocking OpenCode SSE subscriber.
type Options struct {
	// URL is the base URL of `opencode serve`, e.g. "http://127.0.0.1:4096".
	// The subscriber connects to URL + "/event".
	URL string
	// Password is an optional bearer token if opencode serve requires auth.
	Password string
	// OnEvent receives redacted store.Events ready for the daemon fold engine.
	OnEvent func(store.Event)
	// Client is optional; defaults to an http.Client without a global timeout
	// so long-lived SSE streams are not cut short.
	Client         *http.Client
	Logger         *slog.Logger
	InitialBackoff time.Duration
	MaxBackoff     time.Duration
}

// Subscriber streams events from `opencode serve` (GET /event) in the
// background and forwards translated, redacted events to the daemon.
type Subscriber struct {
	opts   Options
	cancel context.CancelFunc
	wg     sync.WaitGroup
	once   sync.Once
}

// NewSubscriber returns a Subscriber for opts.
func NewSubscriber(opts Options) *Subscriber {
	if opts.Client == nil {
		opts.Client = &http.Client{}
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.InitialBackoff <= 0 {
		opts.InitialBackoff = defaultInitialBackoff
	}
	if opts.MaxBackoff <= 0 {
		opts.MaxBackoff = defaultMaxBackoff
	}
	return &Subscriber{opts: opts}
}

// Start launches the SSE subscriber in a background goroutine and returns
// immediately without blocking the caller or any agent.
func (s *Subscriber) Start(ctx context.Context) {
	s.once.Do(func() {
		subCtx, cancel := context.WithCancel(ctx)
		s.cancel = cancel
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			s.Run(subCtx)
		}()
	})
}

// Stop cancels the subscriber and waits for its goroutine to exit.
func (s *Subscriber) Stop() {
	if s.cancel != nil {
		s.cancel()
	}
	s.wg.Wait()
}

// Run connects to GET <URL>/event and reconnects with exponential backoff until
// ctx is cancelled. Network failures are logged and never block callers.
func (s *Subscriber) Run(ctx context.Context) {
	endpoint := strings.TrimRight(s.opts.URL, "/") + "/event"
	backoff := s.opts.InitialBackoff

	for {
		if ctx.Err() != nil {
			return
		}
		connected, err := s.consumeOnce(ctx, endpoint)
		if ctx.Err() != nil {
			return
		}
		if connected {
			backoff = s.opts.InitialBackoff
		}
		if err != nil {
			s.opts.Logger.Debug("opencode sse disconnected", "url", endpoint, "err", err, "retry_in", backoff)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if !connected {
			backoff *= 2
			if backoff > s.opts.MaxBackoff {
				backoff = s.opts.MaxBackoff
			}
		}
	}
}

func (s *Subscriber) consumeOnce(ctx context.Context, endpoint string) (bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("Accept", "text/event-stream")
	if s.opts.Password != "" {
		req.Header.Set("Authorization", "Bearer "+s.opts.Password)
	}

	resp, err := s.opts.Client.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return false, errors.New("unexpected status: " + resp.Status)
	}

	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 0, 64<<10), 4<<20)

	var dataLines []string
	dispatch := func() {
		if len(dataLines) == 0 {
			return
		}
		payload := strings.Join(dataLines, "\n")
		dataLines = dataLines[:0]
		s.handlePayload([]byte(payload))
	}

	for sc.Scan() {
		line := strings.TrimRight(sc.Text(), "\r")
		if line == "" {
			dispatch()
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue // SSE comment / heartbeat
		}
		if val, ok := strings.CutPrefix(line, "data:"); ok {
			val = strings.TrimPrefix(val, " ")
			dataLines = append(dataLines, val)
		}
	}
	dispatch()
	return true, sc.Err()
}

func (s *Subscriber) handlePayload(raw []byte) {
	ev, err := Translate(raw)
	if err != nil {
		if !errors.Is(err, ErrSkip) {
			s.opts.Logger.Debug("opencode sse skip invalid payload", "err", err)
		}
		return
	}
	if s.opts.OnEvent == nil {
		return
	}
	bodyBytes, err := json.Marshal(ev.Body)
	if err != nil {
		return
	}
	s.opts.OnEvent(store.Event{
		TS:      time.Now().UnixMilli(),
		Source:  Source,
		Session: ev.Session,
		Kind:    ev.Kind,
		Body:    redact.Redact(bodyBytes),
	})
}

func extractSessionID(props map[string]any) string {
	return firstString(
		strField(props, "sessionID"),
		strField(props, "session_id"),
		strField(props, "id"),
		nestedStr(props, "info", "id"),
		nestedStr(props, "info", "sessionID"),
		nestedStr(props, "part", "sessionID"),
		nestedStr(props, "part", "session_id"),
	)
}

func strField(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	s, _ := m[key].(string)
	return s
}

func nestedStr(m map[string]any, outer, inner string) string {
	if m == nil {
		return ""
	}
	sub, _ := m[outer].(map[string]any)
	return strField(sub, inner)
}

func firstString(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func clipText(s string) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) <= clip {
		return s
	}
	r := []rune(s)
	return string(r[:clip-1]) + "…"
}
