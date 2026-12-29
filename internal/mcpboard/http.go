package mcpboard

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type HTTPBackend struct {
	addr   string
	token  string
	client *http.Client
}

func NewHTTPBackend(addr, token string) *HTTPBackend {
	return &HTTPBackend{
		addr:   addr,
		token:  token,
		client: &http.Client{Timeout: 10 * time.Second},
	}
}

func (b *HTTPBackend) Sessions(ctx context.Context) ([]Session, error) {
	var out struct {
		Sessions []Session `json:"sessions"`
	}
	if err := b.get(ctx, "/v1/sessions", nil, &out); err != nil {
		return nil, err
	}
	if out.Sessions == nil {
		out.Sessions = []Session{}
	}
	return out.Sessions, nil
}

func (b *HTTPBackend) History(ctx context.Context, session string, limit int) ([]Event, error) {
	q := url.Values{}
	if session != "" {
		q.Set("session", session)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	var out struct {
		Events []Event `json:"events"`
	}
	if err := b.get(ctx, "/v1/events", q, &out); err != nil {
		return nil, err
	}
	if out.Events == nil {
		out.Events = []Event{}
	}
	return out.Events, nil
}

func (b *HTTPBackend) Ingest(ctx context.Context, ev IngestEvent) error {
	source := ev.Source
	if source == "" {
		source = "mcp"
	}
	payload, err := json.Marshal(map[string]any{
		"source":  source,
		"session": ev.Session,
		"kind":    ev.Kind,
		"body":    ev.Body,
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.url("/v1/events", nil), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	b.authorise(req)
	req.Header.Set("Content-Type", "application/json")
	resp, err := b.client.Do(req)
	if err != nil {
		return fmt.Errorf("daemon not reachable at %s: %w", b.addr, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<12))
		return fmt.Errorf("ingest failed: %s: %s", resp.Status, bytes.TrimSpace(msg))
	}
	return nil
}

func (b *HTTPBackend) CreateHandoff(ctx context.Context, req CreateHandoffRequest) (Handoff, error) {
	var out struct {
		Handoff Handoff `json:"handoff"`
	}
	if err := b.postJSON(ctx, "/v1/handoffs", req, http.StatusCreated, &out); err != nil {
		return Handoff{}, err
	}
	return out.Handoff, nil
}

func (b *HTTPBackend) ListHandoffs(ctx context.Context, status, repo string, limit int) ([]Handoff, error) {
	q := url.Values{}
	if status != "" {
		q.Set("status", status)
	}
	if repo != "" {
		q.Set("repo", repo)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	var out struct {
		Handoffs []Handoff `json:"handoffs"`
	}
	if err := b.get(ctx, "/v1/handoffs", q, &out); err != nil {
		return nil, err
	}
	if out.Handoffs == nil {
		out.Handoffs = []Handoff{}
	}
	return out.Handoffs, nil
}

func (b *HTTPBackend) PickupHandoff(ctx context.Context, req PickupHandoffRequest) (HandoffWithContext, error) {
	var out HandoffWithContext
	path := "/v1/handoffs/" + url.PathEscape(req.ID) + "/pickup"
	if err := b.postJSON(ctx, path, req, http.StatusOK, &out); err != nil {
		return HandoffWithContext{}, err
	}
	if out.SessionEvents == nil {
		out.SessionEvents = []Event{}
	}
	return out, nil
}

func (b *HTTPBackend) CompleteHandoff(ctx context.Context, req CompleteHandoffRequest) (Handoff, error) {
	var out struct {
		Handoff Handoff `json:"handoff"`
	}
	path := "/v1/handoffs/" + url.PathEscape(req.ID) + "/complete"
	if err := b.postJSON(ctx, path, req, http.StatusOK, &out); err != nil {
		return Handoff{}, err
	}
	return out.Handoff, nil
}

func (b *HTTPBackend) postJSON(ctx context.Context, path string, in any, wantStatus int, out any) error {
	payload, err := json.Marshal(in)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.url(path, nil), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	b.authorise(req)
	req.Header.Set("Content-Type", "application/json")
	resp, err := b.client.Do(req)
	if err != nil {
		return fmt.Errorf("daemon not reachable at %s: %w", b.addr, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != wantStatus {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<12))
		return b.responseError(ctx, path, resp, msg)
	}
	if out != nil {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			return fmt.Errorf("%s: decode: %w", path, err)
		}
	}
	return nil
}

func (b *HTTPBackend) get(ctx context.Context, path string, q url.Values, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, b.url(path, q), nil)
	if err != nil {
		return err
	}
	b.authorise(req)
	resp, err := b.client.Do(req)
	if err != nil {
		return fmt.Errorf("daemon not reachable at %s: %w", b.addr, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<12))
		return b.responseError(ctx, path, resp, msg)
	}
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		return fmt.Errorf("%s: decode: %w", path, err)
	}
	return nil
}

func (b *HTTPBackend) responseError(ctx context.Context, path string, resp *http.Response, msg []byte) error {
	if err := b.OutdatedDaemonError(ctx, path, resp.StatusCode, msg); err != nil {
		return err
	}
	return fmt.Errorf("%s: %s: %s", path, resp.Status, bytes.TrimSpace(msg))
}

func (b *HTTPBackend) OutdatedDaemonError(ctx context.Context, path string, status int, body []byte) error {
	if !strings.HasPrefix(path, "/v1/") {
		return nil
	}
	text := strings.TrimSpace(string(body))
	missingGet := status == http.StatusNotFound && text == "404 page not found"
	missingPost := status == http.StatusMethodNotAllowed && text == "Method Not Allowed"
	if !missingGet && !missingPost {
		return nil
	}
	daemon := "daemon at " + b.addr
	if version := b.daemonVersion(ctx); version != "" {
		daemon += " (version " + version + ")"
	}
	return fmt.Errorf("%s: %s does not support this route; it is probably older than this CLI, update and restart it", path, daemon)
}

func (b *HTTPBackend) daemonVersion(ctx context.Context) string {
	healthCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(healthCtx, http.MethodGet, "http://"+b.addr+"/healthz", nil)
	if err != nil {
		return ""
	}
	resp, err := b.client.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return ""
	}
	var body struct {
		Version string `json:"version"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<16)).Decode(&body); err != nil {
		return ""
	}
	return strings.TrimSpace(body.Version)
}

func (b *HTTPBackend) authorise(req *http.Request) {
	req.Header.Set("Authorization", "Bearer "+b.token)
}

func (b *HTTPBackend) url(path string, q url.Values) string {
	u := "http://" + b.addr + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	return u
}
