package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

var (
	ErrHandoffNotFound = errors.New("handoff not found")
	ErrHandoffConflict = errors.New("handoff conflict")
)

const (
	defaultHandoffTTLSec = 900
	minHandoffTTLSec     = 30
	maxHandoffTTLSec     = 86400
	defaultHandoffLimit  = 50
	maxHandoffLimit      = 200
)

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

type CreateHandoffInput struct {
	Repo         string
	Branch       string
	Title        string
	FromAgent    string
	FromSession  string
	ToAgent      string
	GitHead      string
	Summary      string
	Remaining    string
	Rejected     string
	Verification string
	Files        []string
	MarkdownPath string
}

type PickupHandoffInput struct {
	ID         string
	Agent      string
	Version    int
	TTLSeconds int
	NowMS      int64
}

type CompleteHandoffInput struct {
	ID           string
	Agent        string
	Summary      string
	Verification string
	Force        bool
	NowMS        int64
}

const handoffCols = `id, repo, branch, title, status, from_agent, from_session, to_agent,
	lease_agent, lease_expires_at, version, git_head, summary, remaining, rejected,
	verification, files_json, markdown_path, created_at, updated_at`

func newHandoffID() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("generate handoff id: %w", err)
	}
	return "hoff_" + hex.EncodeToString(b[:]), nil
}

func clampHandoffTTL(ttl int) int {
	if ttl <= 0 {
		return defaultHandoffTTLSec
	}
	if ttl < minHandoffTTLSec {
		return minHandoffTTLSec
	}
	if ttl > maxHandoffTTLSec {
		return maxHandoffTTLSec
	}
	return ttl
}

func scanHandoff(row interface{ Scan(dest ...any) error }) (Handoff, error) {
	var (
		h         Handoff
		filesJSON string
	)
	err := row.Scan(
		&h.ID, &h.Repo, &h.Branch, &h.Title, &h.Status,
		&h.FromAgent, &h.FromSession, &h.ToAgent,
		&h.LeaseAgent, &h.LeaseExpiresAt, &h.Version,
		&h.GitHead, &h.Summary, &h.Remaining, &h.Rejected,
		&h.Verification, &filesJSON, &h.MarkdownPath,
		&h.CreatedAt, &h.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Handoff{}, ErrHandoffNotFound
		}
		return Handoff{}, err
	}
	if filesJSON != "" {
		_ = json.Unmarshal([]byte(filesJSON), &h.Files)
	}
	if h.Files == nil {
		h.Files = []string{}
	}
	return h, nil
}

func (s *Store) CreateHandoff(ctx context.Context, in CreateHandoffInput) (Handoff, error) {
	id, err := newHandoffID()
	if err != nil {
		return Handoff{}, err
	}
	now := time.Now().UnixMilli()
	files := in.Files
	if files == nil {
		files = []string{}
	}
	filesBytes, err := json.Marshal(files)
	if err != nil {
		return Handoff{}, fmt.Errorf("marshal files: %w", err)
	}
	h := Handoff{
		ID:           id,
		Repo:         strings.TrimSpace(in.Repo),
		Branch:       strings.TrimSpace(in.Branch),
		Title:        strings.TrimSpace(in.Title),
		Status:       "open",
		FromAgent:    strings.TrimSpace(in.FromAgent),
		FromSession:  strings.TrimSpace(in.FromSession),
		ToAgent:      strings.TrimSpace(in.ToAgent),
		Version:      1,
		GitHead:      strings.TrimSpace(in.GitHead),
		Summary:      strings.TrimSpace(in.Summary),
		Remaining:    strings.TrimSpace(in.Remaining),
		Rejected:     strings.TrimSpace(in.Rejected),
		Verification: strings.TrimSpace(in.Verification),
		Files:        files,
		MarkdownPath: strings.TrimSpace(in.MarkdownPath),
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO handoffs (`+handoffCols+`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		h.ID, h.Repo, h.Branch, h.Title, h.Status,
		h.FromAgent, h.FromSession, h.ToAgent,
		"", 0, h.Version,
		h.GitHead, h.Summary, h.Remaining, h.Rejected,
		h.Verification, string(filesBytes), h.MarkdownPath,
		h.CreatedAt, h.UpdatedAt,
	)
	if err != nil {
		return Handoff{}, fmt.Errorf("insert handoff: %w", err)
	}
	return h, nil
}

func (s *Store) SetHandoffMarkdownPath(ctx context.Context, id, mdPath string) (Handoff, error) {
	now := time.Now().UnixMilli()
	res, err := s.db.ExecContext(ctx,
		`UPDATE handoffs SET markdown_path = ?, updated_at = ? WHERE id = ?`,
		strings.TrimSpace(mdPath), now, id,
	)
	if err != nil {
		return Handoff{}, fmt.Errorf("update handoff markdown_path: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Handoff{}, ErrHandoffNotFound
	}
	return s.GetHandoff(ctx, id)
}

func (s *Store) GetHandoff(ctx context.Context, id string) (Handoff, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+handoffCols+` FROM handoffs WHERE id = ?`, id)
	h, err := scanHandoff(row)
	if err != nil {
		return Handoff{}, err
	}
	return h, nil
}

func (s *Store) ListHandoffs(ctx context.Context, status, repo string, limit int) ([]Handoff, error) {
	if limit <= 0 {
		limit = defaultHandoffLimit
	}
	if limit > maxHandoffLimit {
		limit = maxHandoffLimit
	}
	var (
		clauses []string
		args    []any
	)
	if st := strings.TrimSpace(status); st != "" {
		clauses = append(clauses, "status = ?")
		args = append(args, st)
	}
	if rp := strings.TrimSpace(repo); rp != "" {
		clauses = append(clauses, "LOWER(repo) LIKE ?")
		args = append(args, "%"+strings.ToLower(rp)+"%")
	}
	q := `SELECT ` + handoffCols + ` FROM handoffs`
	if len(clauses) > 0 {
		q += ` WHERE ` + strings.Join(clauses, " AND ")
	}
	q += ` ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'claimed' THEN 1 ELSE 2 END, updated_at DESC LIMIT ?`
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("list handoffs: %w", err)
	}
	defer rows.Close()

	out := make([]Handoff, 0)
	for rows.Next() {
		h, err := scanHandoff(rows)
		if err != nil {
			return nil, fmt.Errorf("scan handoff: %w", err)
		}
		out = append(out, h)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("handoff rows: %w", err)
	}
	return out, nil
}

func (s *Store) PickupHandoff(ctx context.Context, in PickupHandoffInput) (Handoff, error) {
	agent := strings.TrimSpace(in.Agent)
	if agent == "" {
		return Handoff{}, fmt.Errorf("agent is required")
	}
	now := in.NowMS
	if now <= 0 {
		now = time.Now().UnixMilli()
	}
	ttl := clampHandoffTTL(in.TTLSeconds)
	expiresAt := now + int64(ttl)*1000

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Handoff{}, fmt.Errorf("begin: %w", err)
	}
	defer tx.Rollback()

	curr, err := scanHandoff(tx.QueryRowContext(ctx, `SELECT `+handoffCols+` FROM handoffs WHERE id = ?`, in.ID))
	if err != nil {
		return Handoff{}, err
	}
	if curr.Status == "done" {
		return Handoff{}, fmt.Errorf("%w: handoff is already done", ErrHandoffConflict)
	}
	if in.Version > 0 && curr.Version != in.Version {
		return Handoff{}, fmt.Errorf("%w: stale version %d (current %d)", ErrHandoffConflict, in.Version, curr.Version)
	}
	if curr.Status == "claimed" && curr.LeaseAgent != "" && curr.LeaseAgent != agent && curr.LeaseExpiresAt > now {
		return Handoff{}, fmt.Errorf("%w: leased by %s until %d", ErrHandoffConflict, curr.LeaseAgent, curr.LeaseExpiresAt)
	}

	res, err := tx.ExecContext(ctx,
		`UPDATE handoffs
		    SET status = 'claimed', lease_agent = ?, lease_expires_at = ?, version = version + 1, updated_at = ?
		  WHERE id = ? AND version = ?`,
		agent, expiresAt, now, in.ID, curr.Version,
	)
	if err != nil {
		return Handoff{}, fmt.Errorf("pickup update: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Handoff{}, fmt.Errorf("%w: concurrent update", ErrHandoffConflict)
	}
	updated, err := scanHandoff(tx.QueryRowContext(ctx, `SELECT `+handoffCols+` FROM handoffs WHERE id = ?`, in.ID))
	if err != nil {
		return Handoff{}, err
	}
	if err := tx.Commit(); err != nil {
		return Handoff{}, fmt.Errorf("commit: %w", err)
	}
	return updated, nil
}

func (s *Store) CompleteHandoff(ctx context.Context, in CompleteHandoffInput) (Handoff, error) {
	agent := strings.TrimSpace(in.Agent)
	if agent == "" {
		return Handoff{}, fmt.Errorf("agent is required")
	}
	now := in.NowMS
	if now <= 0 {
		now = time.Now().UnixMilli()
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Handoff{}, fmt.Errorf("begin: %w", err)
	}
	defer tx.Rollback()

	curr, err := scanHandoff(tx.QueryRowContext(ctx, `SELECT `+handoffCols+` FROM handoffs WHERE id = ?`, in.ID))
	if err != nil {
		return Handoff{}, err
	}
	if curr.Status == "claimed" && curr.LeaseAgent != "" && curr.LeaseAgent != agent && curr.LeaseExpiresAt > now && !in.Force {
		return Handoff{}, fmt.Errorf("%w: leased by %s until %d", ErrHandoffConflict, curr.LeaseAgent, curr.LeaseExpiresAt)
	}

	summary := curr.Summary
	if s := strings.TrimSpace(in.Summary); s != "" {
		summary = s
	}
	verification := curr.Verification
	if v := strings.TrimSpace(in.Verification); v != "" {
		verification = v
	}

	res, err := tx.ExecContext(ctx,
		`UPDATE handoffs
		    SET status = 'done', lease_agent = '', lease_expires_at = 0,
		        summary = ?, verification = ?, version = version + 1, updated_at = ?
		  WHERE id = ? AND version = ?`,
		summary, verification, now, in.ID, curr.Version,
	)
	if err != nil {
		return Handoff{}, fmt.Errorf("complete update: %w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Handoff{}, fmt.Errorf("%w: concurrent update", ErrHandoffConflict)
	}
	updated, err := scanHandoff(tx.QueryRowContext(ctx, `SELECT `+handoffCols+` FROM handoffs WHERE id = ?`, in.ID))
	if err != nil {
		return Handoff{}, err
	}
	if err := tx.Commit(); err != nil {
		return Handoff{}, fmt.Errorf("commit: %w", err)
	}
	return updated, nil
}
