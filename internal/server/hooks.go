package server

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/snxwfairies/snxwboard/internal/adapter/claude"
	"github.com/snxwfairies/snxwboard/internal/redact"
	"github.com/snxwfairies/snxwboard/internal/store"
)

const hookBodyBytes = 32 << 20

func (s *Server) handleClaudeHook(w http.ResponseWriter, r *http.Request) {
	defer w.WriteHeader(http.StatusNoContent)

	if !s.authorized(r) {
		s.log.Warn("claude hook: bad or missing token; re-run `snxw connect claude`")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, hookBodyBytes)
	data, err := io.ReadAll(r.Body)
	if err != nil {
		s.log.Warn("claude hook: read body", "err", err)
		return
	}
	ev, err := claude.Translate(data)
	if errors.Is(err, claude.ErrSkip) {
		return
	}
	if err != nil {
		s.log.Warn("claude hook: bad payload", "err", err)
		return
	}
	session := ev.Session
	if len(session) > maxFieldLen {
		session = session[:maxFieldLen]
	}
	if _, known := s.folder.Get(session); !known {
		claude.Context(&ev, ev.Cwd)
	}
	body, err := json.Marshal(ev.Body)
	if err != nil {
		return
	}
	s.enqueue([]store.Event{{
		TS:      time.Now().UnixMilli(),
		Source:  claude.Source,
		Session: session,
		Kind:    ev.Kind,
		Body:    redact.Redact(body),
	}})
}
