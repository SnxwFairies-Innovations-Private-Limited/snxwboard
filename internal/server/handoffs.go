package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/snxwfairies/snxwboard/internal/redact"
	"github.com/snxwfairies/snxwboard/internal/store"
)

const handoffContextEventsLimit = 40

var errHandoffMirror = errors.New("handoff saved but its Markdown mirror was not written")

type createHandoffBody struct {
	Repo         string   `json:"repo"`
	Branch       string   `json:"branch"`
	Title        string   `json:"title"`
	FromAgent    string   `json:"from_agent"`
	FromSession  string   `json:"from_session"`
	ToAgent      string   `json:"to_agent"`
	GitHead      string   `json:"git_head"`
	Summary      string   `json:"summary"`
	Remaining    string   `json:"remaining"`
	Rejected     string   `json:"rejected"`
	Verification string   `json:"verification"`
	Files        []string `json:"files"`
	MirrorDir    string   `json:"mirror_dir"`
}

type pickupHandoffBody struct {
	Agent      string `json:"agent"`
	Version    int    `json:"version"`
	TTLSeconds int    `json:"ttl_seconds"`
}

type completeHandoffBody struct {
	Agent        string `json:"agent"`
	Summary      string `json:"summary"`
	Verification string `json:"verification"`
	Force        bool   `json:"force"`
}

func redactText(s string) string {
	if s == "" {
		return ""
	}
	encoded, err := json.Marshal(s)
	if err != nil {
		return "[redacted]"
	}
	redacted := redact.Redact(encoded)
	var out string
	if err := json.Unmarshal(redacted, &out); err != nil {
		return "[redacted]"
	}
	return out
}

func redactLine(s string) string {
	return strings.Join(strings.Fields(redactText(s)), " ")
}

func sanitizeHandoffFiles(files []string) []string {
	out := make([]string, 0, len(files))
	for _, f := range files {
		cleaned := redactLine(f)
		if cleaned == "" {
			continue
		}
		if len(cleaned) > 512 {
			cleaned = strings.ToValidUTF8(cleaned[:512], "")
		}
		out = append(out, cleaned)
		if len(out) >= 100 {
			break
		}
	}
	return out
}

func isValidHandoffID(id string) bool {
	if id == "" || len(id) > 80 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

func renderHandoffMarkdown(h store.Handoff) string {
	var sb strings.Builder
	sb.WriteString("---\n")
	fmt.Fprintf(&sb, "id: %s\n", h.ID)
	fmt.Fprintf(&sb, "repo: %s\n", h.Repo)
	if h.Branch != "" {
		fmt.Fprintf(&sb, "branch: %s\n", h.Branch)
	}
	if h.GitHead != "" {
		fmt.Fprintf(&sb, "git_head: %s\n", h.GitHead)
	}
	if h.FromAgent != "" {
		fmt.Fprintf(&sb, "from_agent: %s\n", h.FromAgent)
	}
	if h.FromSession != "" {
		fmt.Fprintf(&sb, "from_session: %s\n", h.FromSession)
	}
	if h.ToAgent != "" {
		fmt.Fprintf(&sb, "to_agent: %s\n", h.ToAgent)
	}
	fmt.Fprintf(&sb, "status: %s\n", h.Status)
	fmt.Fprintf(&sb, "version: %d\n", h.Version)
	sb.WriteString("---\n\n")
	fmt.Fprintf(&sb, "# %s\n\n", h.Title)
	if len(h.Files) > 0 {
		sb.WriteString("## Files\n")
		for _, f := range h.Files {
			fmt.Fprintf(&sb, "- `%s`\n", f)
		}
		sb.WriteString("\n")
	}
	if h.Summary != "" {
		sb.WriteString("## Summary\n")
		sb.WriteString(h.Summary)
		sb.WriteString("\n\n")
	}
	if h.Remaining != "" {
		sb.WriteString("## Remaining\n")
		sb.WriteString(h.Remaining)
		sb.WriteString("\n\n")
	}
	if h.Rejected != "" {
		sb.WriteString("## Rejected Approaches\n")
		sb.WriteString(h.Rejected)
		sb.WriteString("\n\n")
	}
	if h.Verification != "" {
		sb.WriteString("## Verification\n")
		sb.WriteString(h.Verification)
		sb.WriteString("\n")
	}
	return redactText(sb.String())
}

func writeHandoffMirror(repoDir string, h store.Handoff) (string, error) {
	if strings.Contains(repoDir, "..") {
		return "", errors.New("mirror_dir must not contain parent traversal")
	}
	cleanRepo := filepath.Clean(strings.TrimSpace(repoDir))
	absRepo, err := filepath.Abs(cleanRepo)
	if err != nil {
		return "", fmt.Errorf("resolve mirror_dir: %w", err)
	}
	info, err := os.Stat(absRepo)
	if err != nil || !info.IsDir() {
		return "", errors.New("mirror_dir must be an existing directory")
	}
	if !isValidHandoffID(h.ID) {
		return "", errors.New("invalid handoff id")
	}

	baseDir := filepath.Join(absRepo, ".snxw", "handoffs")
	target := filepath.Join(baseDir, h.ID+".md")
	rel, err := filepath.Rel(baseDir, target)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", errors.New("invalid mirror target path")
	}

	if err := os.MkdirAll(baseDir, 0o700); err != nil {
		return "", fmt.Errorf("create handoffs dir: %w", err)
	}
	content := []byte(renderHandoffMarkdown(h))
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, content, 0o600); err != nil {
		return "", fmt.Errorf("write handoff mirror: %w", err)
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return "", fmt.Errorf("replace handoff mirror: %w", err)
	}
	return target, nil
}

func (s *Server) createHandoff(ctx context.Context, in createHandoffBody) (store.Handoff, error) {
	repo := redactLine(in.Repo)
	title := redactLine(in.Title)
	if repo == "" {
		return store.Handoff{}, errors.New("repo is required")
	}
	if title == "" {
		return store.Handoff{}, errors.New("title is required")
	}
	if mirrorDir := strings.TrimSpace(in.MirrorDir); mirrorDir != "" {
		if strings.Contains(mirrorDir, "..") {
			return store.Handoff{}, errors.New("mirror_dir must not contain parent traversal")
		}
		absRepo, err := filepath.Abs(filepath.Clean(mirrorDir))
		if err != nil {
			return store.Handoff{}, fmt.Errorf("resolve mirror_dir: %w", err)
		}
		info, err := os.Stat(absRepo)
		if err != nil || !info.IsDir() {
			return store.Handoff{}, errors.New("mirror_dir must be an existing directory")
		}
	}

	h, err := s.st.CreateHandoff(ctx, store.CreateHandoffInput{
		Repo:         repo,
		Branch:       redactLine(in.Branch),
		Title:        title,
		FromAgent:    redactLine(in.FromAgent),
		FromSession:  redactLine(in.FromSession),
		ToAgent:      redactLine(in.ToAgent),
		GitHead:      redactLine(in.GitHead),
		Summary:      redactText(in.Summary),
		Remaining:    redactText(in.Remaining),
		Rejected:     redactText(in.Rejected),
		Verification: redactText(in.Verification),
		Files:        sanitizeHandoffFiles(in.Files),
	})
	if err != nil {
		return store.Handoff{}, err
	}

	var mirrorErr error
	if mirrorDir := strings.TrimSpace(in.MirrorDir); mirrorDir != "" {
		mdPath, err := writeHandoffMirror(mirrorDir, h)
		if err != nil {
			mirrorErr = fmt.Errorf("%w (id %s): %w", errHandoffMirror, h.ID, err)
		} else if updated, err := s.st.SetHandoffMarkdownPath(ctx, h.ID, mdPath); err == nil {
			h = updated
		}
	}

	evBody, _ := json.Marshal(map[string]any{
		"handoff_id": h.ID,
		"repo":       h.Repo,
		"title":      h.Title,
		"from_agent": h.FromAgent,
		"to_agent":   h.ToAgent,
	})
	s.enqueue([]store.Event{normalizeEvent(store.Event{
		Source:  "handoff",
		Session: h.FromSession,
		Kind:    "handoff.create",
		Body:    evBody,
	})})
	return h, mirrorErr
}

func (s *Server) refreshHandoffMirror(h store.Handoff) {
	if h.MarkdownPath == "" {
		return
	}
	repoDir := filepath.Dir(filepath.Dir(filepath.Dir(h.MarkdownPath)))
	_, _ = writeHandoffMirror(repoDir, h)
}

func (s *Server) pickupHandoff(ctx context.Context, in store.PickupHandoffInput) (store.Handoff, error) {
	h, err := s.st.PickupHandoff(ctx, in)
	if err != nil {
		return store.Handoff{}, err
	}
	s.refreshHandoffMirror(h)
	s.enqueueHandoffEvent("handoff.pickup", h, h.LeaseAgent)
	return h, nil
}

func (s *Server) completeHandoff(ctx context.Context, in store.CompleteHandoffInput) (store.Handoff, error) {
	h, err := s.st.CompleteHandoff(ctx, in)
	if err != nil {
		return store.Handoff{}, err
	}
	s.refreshHandoffMirror(h)
	s.enqueueHandoffEvent("handoff.complete", h, in.Agent)
	return h, nil
}

func (s *Server) enqueueHandoffEvent(kind string, h store.Handoff, agent string) {
	body, _ := json.Marshal(map[string]any{"handoff_id": h.ID, "repo": h.Repo, "agent": agent, "version": h.Version})
	s.enqueue([]store.Event{normalizeEvent(store.Event{Source: "handoff", Session: h.FromSession, Kind: kind, Body: body})})
}

func (s *Server) handoffSessionEvents(ctx context.Context, fromSession string) []store.Event {
	if strings.TrimSpace(fromSession) == "" {
		return []store.Event{}
	}
	evs, err := s.st.QuerySession(ctx, fromSession, 0, 0, handoffContextEventsLimit)
	if err != nil || evs == nil {
		return []store.Event{}
	}
	for i, j := 0, len(evs)-1; i < j; i, j = i+1, j-1 {
		evs[i], evs[j] = evs[j], evs[i]
	}
	return evs
}

func (s *Server) handleListHandoffs(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	status := strings.TrimSpace(q.Get("status"))
	if status != "" && status != "open" && status != "claimed" && status != "done" {
		writeError(w, http.StatusBadRequest, "invalid status")
		return
	}
	limit := 50
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed <= 0 {
			writeError(w, http.StatusBadRequest, "invalid limit")
			return
		}
		limit = parsed
	}
	items, err := s.st.ListHandoffs(r.Context(), status, q.Get("repo"), limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"handoffs": items})
}

func (s *Server) handleCreateHandoff(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	var body createHandoffBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid json: "+err.Error())
		return
	}
	h, err := s.createHandoff(r.Context(), body)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errHandoffMirror) {
			status = http.StatusInternalServerError
		}
		writeError(w, status, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"handoff": h})
}

func (s *Server) handleGetHandoff(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !isValidHandoffID(id) {
		writeError(w, http.StatusBadRequest, "invalid handoff id")
		return
	}
	h, err := s.st.GetHandoff(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrHandoffNotFound) {
			writeError(w, http.StatusNotFound, "handoff not found")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"handoff":        h,
		"session_events": s.handoffSessionEvents(r.Context(), h.FromSession),
	})
}

func (s *Server) handlePickupHandoff(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !isValidHandoffID(id) {
		writeError(w, http.StatusBadRequest, "invalid handoff id")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	var body pickupHandoffBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json: "+err.Error())
		return
	}
	agent := strings.TrimSpace(redactText(body.Agent))
	if agent == "" {
		writeError(w, http.StatusBadRequest, "agent is required")
		return
	}
	h, err := s.pickupHandoff(r.Context(), store.PickupHandoffInput{
		ID:         id,
		Agent:      agent,
		Version:    body.Version,
		TTLSeconds: body.TTLSeconds,
	})
	if err != nil {
		switch {
		case errors.Is(err, store.ErrHandoffNotFound):
			writeError(w, http.StatusNotFound, "handoff not found")
		case errors.Is(err, store.ErrHandoffConflict):
			writeError(w, http.StatusConflict, err.Error())
		default:
			writeError(w, http.StatusBadRequest, err.Error())
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"handoff":        h,
		"session_events": s.handoffSessionEvents(r.Context(), h.FromSession),
	})
}

func (s *Server) handleCompleteHandoff(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !isValidHandoffID(id) {
		writeError(w, http.StatusBadRequest, "invalid handoff id")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	var body completeHandoffBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid json: "+err.Error())
		return
	}
	agent := strings.TrimSpace(redactText(body.Agent))
	if agent == "" {
		writeError(w, http.StatusBadRequest, "agent is required")
		return
	}
	h, err := s.completeHandoff(r.Context(), store.CompleteHandoffInput{
		ID:           id,
		Agent:        agent,
		Summary:      redactText(body.Summary),
		Verification: redactText(body.Verification),
		Force:        body.Force,
	})
	if err != nil {
		switch {
		case errors.Is(err, store.ErrHandoffNotFound):
			writeError(w, http.StatusNotFound, "handoff not found")
		case errors.Is(err, store.ErrHandoffConflict):
			writeError(w, http.StatusConflict, err.Error())
		default:
			writeError(w, http.StatusBadRequest, err.Error())
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"handoff": h})
}
