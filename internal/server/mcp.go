package server

import (
	"context"
	"errors"

	"github.com/snxwfairies/snxwboard/internal/mcpboard"
	"github.com/snxwfairies/snxwboard/internal/store"
)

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
	if !b.srv.enqueue([]store.Event{normalizeEvent(store.Event{Source: source, Session: ev.Session, Kind: ev.Kind, Body: ev.Body})}) {
		return errors.New("ingest buffer full")
	}
	return nil
}

func toMCPHandoff(h store.Handoff) mcpboard.Handoff {
	return mcpboard.Handoff{
		ID:             h.ID,
		Repo:           h.Repo,
		Branch:         h.Branch,
		Title:          h.Title,
		Status:         h.Status,
		FromAgent:      h.FromAgent,
		FromSession:    h.FromSession,
		ToAgent:        h.ToAgent,
		LeaseAgent:     h.LeaseAgent,
		LeaseExpiresAt: h.LeaseExpiresAt,
		Version:        h.Version,
		GitHead:        h.GitHead,
		Summary:        h.Summary,
		Remaining:      h.Remaining,
		Rejected:       h.Rejected,
		Verification:   h.Verification,
		Files:          h.Files,
		MarkdownPath:   h.MarkdownPath,
		CreatedAt:      h.CreatedAt,
		UpdatedAt:      h.UpdatedAt,
	}
}

func toMCPEvents(evs []store.Event) []mcpboard.Event {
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
	return out
}

func (b *localMCPBackend) CreateHandoff(ctx context.Context, req mcpboard.CreateHandoffRequest) (mcpboard.Handoff, error) {
	h, err := b.srv.createHandoff(ctx, createHandoffBody{
		Repo:         req.Repo,
		Branch:       req.Branch,
		Title:        req.Title,
		FromAgent:    req.FromAgent,
		FromSession:  req.FromSession,
		ToAgent:      req.ToAgent,
		GitHead:      req.GitHead,
		Summary:      req.Summary,
		Remaining:    req.Remaining,
		Rejected:     req.Rejected,
		Verification: req.Verification,
		Files:        req.Files,
		MirrorDir:    req.MirrorDir,
	})
	if err != nil {
		return mcpboard.Handoff{}, err
	}
	return toMCPHandoff(h), nil
}

func (b *localMCPBackend) ListHandoffs(ctx context.Context, status, repo string, limit int) ([]mcpboard.Handoff, error) {
	items, err := b.srv.st.ListHandoffs(ctx, status, repo, limit)
	if err != nil {
		return nil, err
	}
	out := make([]mcpboard.Handoff, len(items))
	for i, h := range items {
		out[i] = toMCPHandoff(h)
	}
	return out, nil
}

func (b *localMCPBackend) PickupHandoff(ctx context.Context, req mcpboard.PickupHandoffRequest) (mcpboard.HandoffWithContext, error) {
	h, err := b.srv.st.PickupHandoff(ctx, store.PickupHandoffInput{
		ID:         req.ID,
		Agent:      redactText(req.Agent),
		Version:    req.Version,
		TTLSeconds: req.TTLSeconds,
	})
	if err != nil {
		return mcpboard.HandoffWithContext{}, err
	}
	return mcpboard.HandoffWithContext{
		Handoff:       toMCPHandoff(h),
		SessionEvents: toMCPEvents(b.srv.handoffSessionEvents(ctx, h.FromSession)),
	}, nil
}

func (b *localMCPBackend) CompleteHandoff(ctx context.Context, req mcpboard.CompleteHandoffRequest) (mcpboard.Handoff, error) {
	h, err := b.srv.st.CompleteHandoff(ctx, store.CompleteHandoffInput{
		ID:           req.ID,
		Agent:        redactText(req.Agent),
		Summary:      redactText(req.Summary),
		Verification: redactText(req.Verification),
		Force:        req.Force,
	})
	if err != nil {
		return mcpboard.Handoff{}, err
	}
	return toMCPHandoff(h), nil
}
