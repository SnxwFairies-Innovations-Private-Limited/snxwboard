package server

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/snxwfairies/snxwboard/internal/mcpboard"
	"github.com/snxwfairies/snxwboard/internal/redact"
	"github.com/snxwfairies/snxwboard/internal/store"
)

// localMCPBackend serves mcpboard.Backend directly in-process against the
// daemon's store and ingest queue, so POST /mcp shares the exact same tools
// and data as `snxw mcp` over stdio without an extra loopback hop.
type localMCPBackend struct {
	srv *Server
}

func (b *localMCPBackend) Sessions(ctx context.Context) ([]mcpboard.Session, error) {
	_, sessions, err := b.srv.snapshotSessions(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]mcpboard.Session, len(sessions))
	for i, s := range sessions {
		out[i] = mcpboard.Session{
			ID:        s.ID,
			Source:    s.Source,
			Repo:      s.Repo,
			Branch:    s.Branch,
			Title:     s.Title,
			Status:    s.Status,
			Tool:      s.Tool,
			ToolCalls: s.ToolCalls,
			Errors:    s.Errors,
			UpdatedAt: s.UpdatedAt,
		}
	}
	return out, nil
}

func (b *localMCPBackend) History(ctx context.Context, session string, limit int) ([]mcpboard.Event, error) {
	if limit <= 0 {
		limit = historyDefault
	}
	if limit > historyMax {
		limit = historyMax
	}
	var (
		evs []store.Event
		err error
	)
	if session == "" {
		evs, err = b.srv.st.QueryRecent(ctx, int64(limit))
	} else {
		evs, err = b.srv.st.QuerySession(ctx, session, 0, 0, int64(limit))
	}
	if err != nil {
		return nil, err
	}
	out := make([]mcpboard.Event, len(evs))
	for i, ev := range evs {
		out[i] = mcpboard.Event{
			Seq:     ev.Seq,
			TS:      ev.TS,
			Source:  ev.Source,
			Session: ev.Session,
			Kind:    ev.Kind,
			Body:    ev.Body,
		}
	}
	return out, nil
}

func (b *localMCPBackend) Ingest(_ context.Context, ev mcpboard.IngestEvent) error {
	source := ev.Source
	if source == "" {
		source = "mcp"
	}
	if err := checkField("source", source); err != nil {
		return err
	}
	if err := checkField("kind", ev.Kind); err != nil {
		return err
	}
	body := redact.Redact(ev.Body)
	if len(body) == 0 {
		body = json.RawMessage("null")
	}
	session := ev.Session
	if session == "" {
		session = source
	}
	if !b.srv.enqueue([]store.Event{{
		TS:      time.Now().UnixMilli(),
		Source:  source,
		Session: session,
		Kind:    ev.Kind,
		Body:    body,
	}}) {
		return errors.New("ingest buffer full")
	}
	return nil
}
