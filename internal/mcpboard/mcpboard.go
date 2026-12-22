package mcpboard

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
)

const ProtocolVersion = "2025-06-18"

type Session struct {
	ID        string `json:"id"`
	Source    string `json:"source,omitempty"`
	Repo      string `json:"repo,omitempty"`
	Branch    string `json:"branch,omitempty"`
	Title     string `json:"title,omitempty"`
	Status    string `json:"status"`
	Tool      string `json:"tool,omitempty"`
	ToolCalls int    `json:"toolCalls"`
	Errors    int    `json:"errors"`
	UpdatedAt int64  `json:"updatedAt,omitempty"`
}

type Event struct {
	Seq     int64           `json:"seq"`
	TS      int64           `json:"ts,omitempty"`
	Source  string          `json:"source,omitempty"`
	Session string          `json:"session,omitempty"`
	Kind    string          `json:"kind"`
	Body    json.RawMessage `json:"body,omitempty"`
}

type IngestEvent struct {
	Kind    string          `json:"kind"`
	Session string          `json:"session,omitempty"`
	Source  string          `json:"source,omitempty"`
	Body    json.RawMessage `json:"body,omitempty"`
}

type Handoff struct {
	ID             string   `json:"id"`
	Repo           string   `json:"repo"`
	Branch         string   `json:"branch,omitempty"`
	Title          string   `json:"title"`
	Status         string   `json:"status"`
	FromAgent      string   `json:"from_agent,omitempty"`
	FromSession    string   `json:"from_session,omitempty"`
	ToAgent        string   `json:"to_agent,omitempty"`
	LeaseAgent     string   `json:"lease_agent,omitempty"`
	LeaseExpiresAt int64    `json:"lease_expires_at,omitempty"`
	Version        int      `json:"version"`
	GitHead        string   `json:"git_head,omitempty"`
	Summary        string   `json:"summary,omitempty"`
	Remaining      string   `json:"remaining,omitempty"`
	Rejected       string   `json:"rejected,omitempty"`
	Verification   string   `json:"verification,omitempty"`
	Files          []string `json:"files,omitempty"`
	MarkdownPath   string   `json:"markdown_path,omitempty"`
	CreatedAt      int64    `json:"created_at"`
	UpdatedAt      int64    `json:"updated_at"`
}

type CreateHandoffRequest struct {
	Repo         string   `json:"repo"`
	Branch       string   `json:"branch,omitempty"`
	Title        string   `json:"title"`
	FromAgent    string   `json:"from_agent,omitempty"`
	FromSession  string   `json:"from_session,omitempty"`
	ToAgent      string   `json:"to_agent,omitempty"`
	GitHead      string   `json:"git_head,omitempty"`
	Summary      string   `json:"summary,omitempty"`
	Remaining    string   `json:"remaining,omitempty"`
	Rejected     string   `json:"rejected,omitempty"`
	Verification string   `json:"verification,omitempty"`
	Files        []string `json:"files,omitempty"`
	MirrorDir    string   `json:"mirror_dir,omitempty"`
}

type PickupHandoffRequest struct {
	ID         string `json:"id"`
	Agent      string `json:"agent"`
	Version    int    `json:"version,omitempty"`
	TTLSeconds int    `json:"ttl_seconds,omitempty"`
}

type CompleteHandoffRequest struct {
	ID           string `json:"id"`
	Agent        string `json:"agent"`
	Summary      string `json:"summary,omitempty"`
	Verification string `json:"verification,omitempty"`
	Force        bool   `json:"force,omitempty"`
}

type HandoffWithContext struct {
	Handoff       Handoff `json:"handoff"`
	SessionEvents []Event `json:"session_events"`
}

type Backend interface {
	Sessions(ctx context.Context) ([]Session, error)
	History(ctx context.Context, session string, limit int) ([]Event, error)
	Ingest(ctx context.Context, ev IngestEvent) error
	CreateHandoff(ctx context.Context, req CreateHandoffRequest) (Handoff, error)
	ListHandoffs(ctx context.Context, status, repo string, limit int) ([]Handoff, error)
	PickupHandoff(ctx context.Context, req PickupHandoffRequest) (HandoffWithContext, error)
	CompleteHandoff(ctx context.Context, req CompleteHandoffRequest) (Handoff, error)
}

type Server struct {
	backend Backend
	mu      sync.Mutex
}

func New(b Backend) *Server { return &Server{backend: b} }

func (s *Server) Serve(ctx context.Context, in io.Reader, out io.Writer) error {
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	w := bufio.NewWriter(out)
	defer w.Flush()

	lines := make(chan string)
	readErr := make(chan error, 1)
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for sc.Scan() {
			select {
			case lines <- sc.Text():
			case <-ctx.Done():
				return
			case <-stop:
				return
			}
		}
		if err := sc.Err(); err != nil {
			readErr <- err
		}
		close(lines)
	}()

	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		var line string
		select {
		case <-ctx.Done():
			return ctx.Err()
		case l, ok := <-lines:
			if !ok {
				select {
				case err := <-readErr:
					return err
				default:
					return nil
				}
			}
			line = l
		}
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var req request
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			if err := s.write(w, errorResponse(nil, codeParse, "invalid JSON: "+err.Error())); err != nil {
				return err
			}
			continue
		}
		resp, send := s.handle(ctx, req)
		if !send {
			continue
		}
		if err := s.write(w, resp); err != nil {
			return err
		}
	}
}

func (s *Server) write(w *bufio.Writer, v any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if _, err := w.Write(b); err != nil {
		return err
	}
	if err := w.WriteByte('\n'); err != nil {
		return err
	}
	return w.Flush()
}

type request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

const (
	codeParse    = -32700
	codeInvalid  = -32600
	codeMethod   = -32601
	codeParams   = -32602
	codeInternal = -32603
)

func errorResponse(id json.RawMessage, code int, msg string) response {
	if id == nil {
		id = json.RawMessage("null")
	}
	return response{JSONRPC: "2.0", ID: id, Error: &rpcError{Code: code, Message: msg}}
}

func (s *Server) handle(ctx context.Context, req request) (response, bool) {
	if req.ID == nil {
		return response{}, false
	}
	switch req.Method {
	case "initialize":
		return response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{
			"protocolVersion": ProtocolVersion,
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": "snxwboard", "version": "1"},
			"instructions": "Live state of every coding-agent session on this machine. " +
				"Call whats_running before starting work so you do not edit a repo another agent is in, " +
				"and notify_me when you need the human.",
		}}, true
	case "ping":
		return response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}}, true
	case "tools/list":
		return response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{"tools": tools()}}, true
	case "tools/call":
		var call struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &call); err != nil {
			return errorResponse(req.ID, codeParams, "params must be {name, arguments}"), true
		}
		res, err := s.callTool(ctx, call.Name, call.Arguments)
		if err != nil {
			var unknown unknownTool
			if errors.As(err, &unknown) {
				return errorResponse(req.ID, codeParams, err.Error()), true
			}
			return response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{
				"content": []map[string]any{{"type": "text", "text": err.Error()}},
				"isError": true,
			}}, true
		}
		return response{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{
			"content": []map[string]any{{"type": "text", "text": res}},
		}}, true
	default:
		return errorResponse(req.ID, codeMethod, "unknown method "+req.Method), true
	}
}

type unknownTool struct{ name string }

func (u unknownTool) Error() string { return "unknown tool " + u.name }

type tool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

func object(props map[string]any, required ...string) map[string]any {
	if props == nil {
		props = map[string]any{}
	}
	schema := map[string]any{"type": "object", "properties": props, "additionalProperties": false}
	if len(required) > 0 {
		schema["required"] = required
	} else {
		schema["required"] = []string{}
	}
	return schema
}

func str(desc string) map[string]any {
	return map[string]any{"type": "string", "description": desc}
}

func tools() []tool {
	return []tool{
		{
			Name: "whats_running",
			Description: "Summary of every session on this machine: counts by status, and which sessions are " +
				"waiting on the human. Call this first when deciding whether a repo is safe to touch.",
			InputSchema: object(nil),
		},
		{
			Name:        "list_sessions",
			Description: "Every session, sessions waiting for the human first. Filter by status when you only care about one.",
			InputSchema: object(map[string]any{
				"status": str("Keep only this status: running, waiting_for_you, idle, done or failed."),
				"repo":   str("Keep only sessions whose repo contains this text."),
			}),
		},
		{
			Name:        "get_session",
			Description: "One session by id, with its current tool, counts and status.",
			InputSchema: object(map[string]any{"id": str("Session id, as returned by list_sessions.")}, "id"),
		},
		{
			Name:        "search_feed",
			Description: "Search recent events for a text match. Use it to find what an agent was doing when something broke.",
			InputSchema: object(map[string]any{
				"query":   str("Case-insensitive text to look for in the event kind or body."),
				"session": str("Only events from this session id."),
				"limit":   map[string]any{"type": "integer", "description": "Maximum events to scan. Default 200, max 1000.", "minimum": 1, "maximum": 1000},
			}, "query"),
		},
		{
			Name: "notify_me",
			Description: "Ask the human for attention. Records an attention event, which puts the session at the top " +
				"of the board and fires a desktop notification, then returns immediately.",
			InputSchema: object(map[string]any{
				"message": str("What you need from the human, in one line."),
				"session": str("Session to attach it to; pass an id from list_sessions."),
			}, "message", "session"),
		},
		{
			Name:        "snxw_ingest",
			Description: "Record one event from this agent, so the board shows what you are doing. Adapters use this; an agent without one can too.",
			InputSchema: object(map[string]any{
				"kind":    str("Event kind: session.start, tool.start, tool.end, prompt.submit, attention, turn.end, session.end or error."),
				"session": str("Session id to attribute the event to."),
				"body":    map[string]any{"type": "object", "description": "Optional event payload, stored as compact JSON."},
			}, "kind"),
		},
		{
			Name:        "create_handoff",
			Description: "Create a structured, secret-redacted handoff packet anchored to a session id and optional git-readable markdown mirror.",
			InputSchema: object(map[string]any{
				"repo":         str("Repository name."),
				"title":        str("Short handoff title."),
				"branch":       str("Active git branch."),
				"from_agent":   str("Outgoing agent name."),
				"from_session": str("Outgoing session id for pull-based event retrieval."),
				"to_agent":     str("Intended incoming agent name."),
				"git_head":     str("Current git commit SHA."),
				"summary":      str("Concise ground-truth summary of what is done."),
				"remaining":    str("Remaining tasks for the next agent."),
				"rejected":     str("Approaches tried and rejected."),
				"verification": str("Commands and results already verified."),
				"files":        map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Relevant repository paths."},
				"mirror_dir":   str("Optional existing repo directory to write .snxw/handoffs/<id>.md."),
			}, "repo", "title"),
		},
		{
			Name:        "list_handoffs",
			Description: "List local handoffs ordered by open and claimed first.",
			InputSchema: object(map[string]any{
				"status": str("Optional filter: open, claimed, or done."),
				"repo":   str("Optional case-insensitive repo substring filter."),
				"limit":  map[string]any{"type": "integer", "minimum": 1, "maximum": 200},
			}),
		},
		{
			Name:        "pickup_handoff",
			Description: "Atomically claim a handoff lease and return the handoff plus recent raw events from from_session.",
			InputSchema: object(map[string]any{
				"id":          str("Handoff id."),
				"agent":       str("Claiming agent name."),
				"version":     map[string]any{"type": "integer", "minimum": 1, "description": "Optional expected version for optimistic concurrency."},
				"ttl_seconds": map[string]any{"type": "integer", "minimum": 30, "maximum": 86400, "description": "Lease duration in seconds (default 900)."},
			}, "id", "agent"),
		},
		{
			Name:        "complete_handoff",
			Description: "Mark a handoff done and release its lease.",
			InputSchema: object(map[string]any{
				"id":           str("Handoff id."),
				"agent":        str("Completing agent name."),
				"summary":      str("Optional updated summary."),
				"verification": str("Optional verification commands and results."),
				"force":        map[string]any{"type": "boolean", "description": "Complete even if leased by another agent."},
			}, "id", "agent"),
		},
	}
}

func (s *Server) callTool(ctx context.Context, name string, args json.RawMessage) (string, error) {
	if len(args) == 0 {
		args = json.RawMessage("{}")
	}
	switch name {
	case "whats_running":
		return s.whatsRunning(ctx)
	case "list_sessions":
		var in struct {
			Status string `json:"status"`
			Repo   string `json:"repo"`
		}
		_ = json.Unmarshal(args, &in)
		sessions, err := s.backend.Sessions(ctx)
		if err != nil {
			return "", err
		}
		kept := make([]Session, 0, len(sessions))
		for _, sess := range sessions {
			if in.Status != "" && sess.Status != in.Status {
				continue
			}
			if in.Repo != "" && !strings.Contains(strings.ToLower(sess.Repo), strings.ToLower(in.Repo)) {
				continue
			}
			kept = append(kept, sess)
		}
		sortByAttention(kept)
		return jsonText(map[string]any{"sessions": kept, "count": len(kept)})
	case "get_session":
		var in struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(args, &in); err != nil || in.ID == "" {
			return "", fmt.Errorf("id is required")
		}
		sessions, err := s.backend.Sessions(ctx)
		if err != nil {
			return "", err
		}
		for _, sess := range sessions {
			if sess.ID == in.ID {
				return jsonText(sess)
			}
		}
		return "", fmt.Errorf("no session with id %q", in.ID)
	case "search_feed":
		var in struct {
			Query   string `json:"query"`
			Session string `json:"session"`
			Limit   int    `json:"limit"`
		}
		if err := json.Unmarshal(args, &in); err != nil {
			return "", fmt.Errorf("query is required")
		}
		if strings.TrimSpace(in.Query) == "" {
			return "", fmt.Errorf("query is required")
		}
		if in.Limit <= 0 {
			in.Limit = 200
		}
		if in.Limit > 1000 {
			in.Limit = 1000
		}
		events, err := s.backend.History(ctx, in.Session, in.Limit)
		if err != nil {
			return "", err
		}
		needle := strings.ToLower(in.Query)
		matches := make([]Event, 0, 8)
		for _, ev := range events {
			if strings.Contains(strings.ToLower(ev.Kind), needle) || strings.Contains(strings.ToLower(string(ev.Body)), needle) {
				matches = append(matches, ev)
			}
		}
		return jsonText(map[string]any{"events": matches, "count": len(matches), "scanned": len(events)})
	case "notify_me":
		var in struct {
			Message string `json:"message"`
			Session string `json:"session"`
		}
		_ = json.Unmarshal(args, &in)
		msg := strings.TrimSpace(in.Message)
		if msg == "" {
			return "", fmt.Errorf("message is required")
		}
		session := strings.TrimSpace(in.Session)
		if session == "" {
			return "", fmt.Errorf("session is required: pass an id from list_sessions")
		}
		body, _ := json.Marshal(map[string]any{"message": msg, "reason": "agent requested attention"})
		if err := s.backend.Ingest(ctx, IngestEvent{Kind: "attention", Session: session, Source: "mcp", Body: body}); err != nil {
			return "", err
		}
		return jsonText(map[string]any{"notified": true, "message": msg})
	case "snxw_ingest":
		var in struct {
			Kind    string          `json:"kind"`
			Session string          `json:"session"`
			Body    json.RawMessage `json:"body"`
		}
		if err := json.Unmarshal(args, &in); err != nil {
			return "", fmt.Errorf("kind is required")
		}
		k := strings.TrimSpace(in.Kind)
		if k == "" {
			return "", fmt.Errorf("kind is required")
		}
		if !knownKind(k) {
			return "", fmt.Errorf("unknown kind %q: use session.start, tool.start, tool.end, prompt.submit, attention, turn.end, session.end or error", k)
		}
		if err := s.backend.Ingest(ctx, IngestEvent{Kind: k, Session: in.Session, Source: "mcp", Body: in.Body}); err != nil {
			return "", err
		}
		return jsonText(map[string]any{"accepted": true, "kind": k})
	case "create_handoff":
		var in CreateHandoffRequest
		if err := json.Unmarshal(args, &in); err != nil {
			return "", fmt.Errorf("invalid create_handoff arguments: %w", err)
		}
		if strings.TrimSpace(in.Repo) == "" || strings.TrimSpace(in.Title) == "" {
			return "", fmt.Errorf("repo and title are required")
		}
		h, err := s.backend.CreateHandoff(ctx, in)
		if err != nil {
			return "", err
		}
		return jsonText(map[string]any{"handoff": h})
	case "list_handoffs":
		var in struct {
			Status string `json:"status"`
			Repo   string `json:"repo"`
			Limit  int    `json:"limit"`
		}
		_ = json.Unmarshal(args, &in)
		items, err := s.backend.ListHandoffs(ctx, in.Status, in.Repo, in.Limit)
		if err != nil {
			return "", err
		}
		if items == nil {
			items = []Handoff{}
		}
		return jsonText(map[string]any{"handoffs": items, "count": len(items)})
	case "pickup_handoff":
		var in PickupHandoffRequest
		if err := json.Unmarshal(args, &in); err != nil {
			return "", fmt.Errorf("invalid pickup_handoff arguments: %w", err)
		}
		if strings.TrimSpace(in.ID) == "" || strings.TrimSpace(in.Agent) == "" {
			return "", fmt.Errorf("id and agent are required")
		}
		out, err := s.backend.PickupHandoff(ctx, in)
		if err != nil {
			return "", err
		}
		if out.SessionEvents == nil {
			out.SessionEvents = []Event{}
		}
		return jsonText(out)
	case "complete_handoff":
		var in CompleteHandoffRequest
		if err := json.Unmarshal(args, &in); err != nil {
			return "", fmt.Errorf("invalid complete_handoff arguments: %w", err)
		}
		if strings.TrimSpace(in.ID) == "" || strings.TrimSpace(in.Agent) == "" {
			return "", fmt.Errorf("id and agent are required")
		}
		h, err := s.backend.CompleteHandoff(ctx, in)
		if err != nil {
			return "", err
		}
		return jsonText(map[string]any{"handoff": h})
	default:
		return "", unknownTool{name: name}
	}
}

func knownKind(k string) bool {
	switch k {
	case "session.start", "tool.start", "tool.end", "prompt.submit", "attention", "turn.end", "session.end", "error":
		return true
	}
	return false
}

func (s *Server) whatsRunning(ctx context.Context) (string, error) {
	sessions, err := s.backend.Sessions(ctx)
	if err != nil {
		return "", err
	}
	counts := map[string]int{}
	waiting := make([]Session, 0, 4)
	active := make([]Session, 0, 8)
	for _, sess := range sessions {
		counts[sess.Status]++
		switch sess.Status {
		case "waiting_for_you":
			waiting = append(waiting, sess)
		case "running":
			active = append(active, sess)
		}
	}
	sortByAttention(waiting)
	sortByAttention(active)
	return jsonText(map[string]any{
		"total":          len(sessions),
		"byStatus":       counts,
		"waitingOnHuman": waiting,
		"running":        active,
	})
}

func sortByAttention(sessions []Session) {
	rank := func(s string) int {
		switch s {
		case "waiting_for_you":
			return 0
		case "failed":
			return 1
		case "running":
			return 2
		case "idle":
			return 3
		default:
			return 4
		}
	}
	sort.SliceStable(sessions, func(i, j int) bool {
		ri, rj := rank(sessions[i].Status), rank(sessions[j].Status)
		if ri != rj {
			return ri < rj
		}
		return sessions[i].UpdatedAt > sessions[j].UpdatedAt
	})
}

func jsonText(v any) (string, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	return string(b), nil
}
