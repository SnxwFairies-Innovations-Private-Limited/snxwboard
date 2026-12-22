package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"

	_ "modernc.org/sqlite"
)

type Event struct {
	Seq     int64           `json:"seq"`
	TS      int64           `json:"ts"`
	Source  string          `json:"source"`
	Session string          `json:"session"`
	Kind    string          `json:"kind"`
	Body    json.RawMessage `json:"body"`
}

type Store struct {
	db *sql.DB
}

const schema = `
CREATE TABLE IF NOT EXISTS events (
	seq     INTEGER PRIMARY KEY AUTOINCREMENT,
	ts      INTEGER NOT NULL,
	source  TEXT    NOT NULL,
	session TEXT    NOT NULL DEFAULT '',
	kind    TEXT    NOT NULL,
	body    BLOB
);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS events_session ON events(session, seq);
CREATE TABLE IF NOT EXISTS sessions (
	id          TEXT PRIMARY KEY,
	data        BLOB    NOT NULL,
	updated_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS handoffs (
	id               TEXT    PRIMARY KEY,
	repo             TEXT    NOT NULL,
	branch           TEXT    NOT NULL DEFAULT '',
	title            TEXT    NOT NULL,
	status           TEXT    NOT NULL DEFAULT 'open' CHECK(status IN ('open','claimed','done')),
	from_agent       TEXT    NOT NULL DEFAULT '',
	from_session     TEXT    NOT NULL DEFAULT '',
	to_agent         TEXT    NOT NULL DEFAULT '',
	lease_agent      TEXT    NOT NULL DEFAULT '',
	lease_expires_at INTEGER NOT NULL DEFAULT 0,
	version          INTEGER NOT NULL DEFAULT 1,
	git_head         TEXT    NOT NULL DEFAULT '',
	summary          TEXT    NOT NULL DEFAULT '',
	remaining        TEXT    NOT NULL DEFAULT '',
	rejected         TEXT    NOT NULL DEFAULT '',
	verification     TEXT    NOT NULL DEFAULT '',
	files_json       TEXT    NOT NULL DEFAULT '[]',
	markdown_path    TEXT    NOT NULL DEFAULT '',
	created_at       INTEGER NOT NULL,
	updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS handoffs_status ON handoffs(status, updated_at);
CREATE INDEX IF NOT EXISTS handoffs_repo ON handoffs(repo, status, updated_at);
`

type SessionRow struct {
	ID         string
	Data       json.RawMessage
	UpdatedSeq int64
}

type FoldFunc func(evs []Event) []SessionRow

type queryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

func Open(path string) (*Store, error) {
	dsn := "file:" + path + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)&_txlock=immediate"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, fmt.Errorf("init schema: %w", err)
	}
	return &Store{db: db}, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) InsertBatch(ctx context.Context, evs []Event) error {
	return s.WriteBatch(ctx, evs, nil)
}

func (s *Store) WriteBatch(ctx context.Context, evs []Event, fold FoldFunc) error {
	if len(evs) == 0 && fold == nil {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	defer tx.Rollback()

	stmt, err := tx.PrepareContext(ctx, `INSERT INTO events(ts, source, session, kind, body) VALUES(?,?,?,?,?)`)
	if err != nil {
		return fmt.Errorf("prepare: %w", err)
	}
	defer stmt.Close()

	for i := range evs {
		res, err := stmt.ExecContext(ctx, evs[i].TS, evs[i].Source, evs[i].Session, evs[i].Kind, []byte(evs[i].Body))
		if err != nil {
			return fmt.Errorf("insert: %w", err)
		}
		seq, err := res.LastInsertId()
		if err != nil {
			return fmt.Errorf("last insert id: %w", err)
		}
		evs[i].Seq = seq
	}

	if fold != nil {
		for _, row := range fold(evs) {
			if row.ID == "" {
				continue
			}
			_, err := tx.ExecContext(ctx, `
				INSERT INTO sessions(id, data, updated_seq) VALUES(?,?,?)
				ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated_seq=excluded.updated_seq`,
				row.ID, []byte(row.Data), row.UpdatedSeq)
			if err != nil {
				return fmt.Errorf("upsert session %s: %w", row.ID, err)
			}
		}
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	return nil
}

func (s *Store) LoadSessions(ctx context.Context) ([]SessionRow, error) {
	return querySessions(ctx, s.db)
}

func (s *Store) SnapshotSessions(ctx context.Context) (int64, []SessionRow, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return 0, nil, fmt.Errorf("begin: %w", err)
	}
	defer tx.Rollback()

	var seq int64
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) FROM events`).Scan(&seq); err != nil {
		return 0, nil, fmt.Errorf("max seq: %w", err)
	}
	rows, err := querySessions(ctx, tx)
	if err != nil {
		return 0, nil, err
	}
	if err := tx.Commit(); err != nil {
		return 0, nil, fmt.Errorf("commit: %w", err)
	}
	return seq, rows, nil
}

func querySessions(ctx context.Context, q queryer) ([]SessionRow, error) {
	rows, err := q.QueryContext(ctx, `SELECT id, data, updated_seq FROM sessions ORDER BY id`)
	if err != nil {
		return nil, fmt.Errorf("query sessions: %w", err)
	}
	defer rows.Close()

	var out []SessionRow
	for rows.Next() {
		var (
			row  SessionRow
			data []byte
		)
		if err := rows.Scan(&row.ID, &data, &row.UpdatedSeq); err != nil {
			return nil, fmt.Errorf("scan session: %w", err)
		}
		row.Data = json.RawMessage(data)
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("session rows: %w", err)
	}
	return out, nil
}

func (s *Store) QuerySession(ctx context.Context, session string, after, before, limit int64) ([]Event, error) {
	var (
		rows *sql.Rows
		err  error
	)
	switch {
	case after > 0:
		rows, err = s.db.QueryContext(ctx,
			`SELECT seq, ts, source, session, kind, body FROM events WHERE session = ? AND seq > ? ORDER BY seq LIMIT ?`,
			session, after, limit)
	case before > 0:
		rows, err = s.db.QueryContext(ctx,
			`SELECT seq, ts, source, session, kind, body FROM events WHERE session = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
			session, before, limit)
	default:
		rows, err = s.db.QueryContext(ctx,
			`SELECT seq, ts, source, session, kind, body FROM events WHERE session = ? ORDER BY seq DESC LIMIT ?`,
			session, limit)
	}
	if err != nil {
		return nil, fmt.Errorf("query session: %w", err)
	}
	return scanEvents(rows)
}

func (s *Store) QueryAfter(ctx context.Context, after int64, limit int) ([]Event, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT seq, ts, source, session, kind, body FROM events WHERE seq > ? ORDER BY seq LIMIT ?`,
		after, limit)
	if err != nil {
		return nil, fmt.Errorf("query: %w", err)
	}
	return scanEvents(rows)
}

func (s *Store) QueryRecent(ctx context.Context, limit int64) ([]Event, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT seq, ts, source, session, kind, body FROM events ORDER BY seq DESC LIMIT ?`, limit)
	if err != nil {
		return nil, fmt.Errorf("query: %w", err)
	}
	evs, err := scanEvents(rows)
	if err != nil {
		return nil, err
	}
	for i, j := 0, len(evs)-1; i < j; i, j = i+1, j-1 {
		evs[i], evs[j] = evs[j], evs[i]
	}
	return evs, nil
}

func scanEvents(rows *sql.Rows) ([]Event, error) {
	defer rows.Close()

	var out []Event
	for rows.Next() {
		var (
			ev   Event
			body []byte
		)
		if err := rows.Scan(&ev.Seq, &ev.TS, &ev.Source, &ev.Session, &ev.Kind, &body); err != nil {
			return nil, fmt.Errorf("scan: %w", err)
		}
		ev.Body = json.RawMessage(body)
		out = append(out, ev)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("rows: %w", err)
	}
	return out, nil
}
