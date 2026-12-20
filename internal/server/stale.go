package server

import (
	"encoding/json"
	"time"

	"github.com/snxwfairies/snxwboard/internal/fold"
	"github.com/snxwfairies/snxwboard/internal/store"
)

const (
	defaultStaleAfter = 6 * time.Hour
	staleSweepEvery   = time.Minute
)

func (s *Server) staleLoop() {
	defer s.wg.Done()
	ticker := time.NewTicker(staleSweepEvery)
	defer ticker.Stop()
	for {
		s.sweepStale(time.Now())
		select {
		case <-ticker.C:
		case <-s.done:
			return
		}
	}
}

func (s *Server) sweepStale(now time.Time) int {
	cutoff := now.Add(-s.staleAfter).UnixMilli()
	stale := s.folder.Stale(cutoff)
	if len(stale) == 0 {
		return 0
	}
	body, _ := json.Marshal(map[string]any{"reason": "stale", "staleBefore": cutoff})
	evs := make([]store.Event, 0, len(stale))
	for _, sess := range stale {
		evs = append(evs, staleEnd(sess, now.UnixMilli(), body))
	}
	if !s.enqueue(evs) {
		return 0
	}
	s.log.Info("ended stale sessions", "count", len(evs), "silentFor", s.staleAfter.String())
	return len(evs)
}

func staleEnd(sess fold.Session, ts int64, body json.RawMessage) store.Event {
	source := sess.Source
	if source == "" {
		source = "snxw"
	}
	return store.Event{TS: ts, Source: source, Session: sess.ID, Kind: fold.KindSessionEnd, Body: body}
}
