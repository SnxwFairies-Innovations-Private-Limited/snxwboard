package cloudsync

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/snxwfairies/snxwboard/internal/fold"
	"github.com/snxwfairies/snxwboard/internal/store"
)

// edgeOpsVerifier is a faithful Go re-implementation of handleOpsEvent from
// edge/src/ops.ts (hosted control plane). Every check — header names, regexes,
// 300-second replay window, 1 MiB raw and decompressed body caps, HMAC over
// "<timestamp>.<rawBody>" (plus legacy raw-body fallback), gzip/identity
// handling, event normalisation, and idempotent INSERT OR IGNORE deduplication
// — mirrors edge/src/ops.ts line by line.
type edgeOpsVerifier struct {
	secret string
	now    func() time.Time

	mu                 sync.Mutex
	seenIDs            map[string]edgeNormalisedEvent
	lastPrefixedValid  bool
	lastRawValid       bool
	lastNormalisedList []edgeNormalisedEvent
}

type edgeNormalisedEvent struct {
	ID      string
	Type    string
	Source  string
	Payload any
}

type edgeOpsResponse struct {
	Accepted   int `json:"accepted"`
	Duplicates int `json:"duplicates"`
	Events     []struct {
		ID     string `json:"id"`
		Type   string `json:"type"`
		Source string `json:"source"`
	} `json:"events"`
}

const (
	edgeMaxBodyBytes   = 1024 * 1024 // MAX_BODY_BYTES in edge/src/ops.ts
	edgeMaxSkewSeconds = 300         // MAX_SKEW_SECONDS in edge/src/ops.ts
)

var (
	edgeTimestampRe = regexp.MustCompile(`^\d+$`)
	edgeHex64Re     = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	edgeShaPrefixRe = regexp.MustCompile(`(?i)^sha256=`)
)

func newEdgeOpsVerifier(secret string, now func() time.Time) *edgeOpsVerifier {
	if now == nil {
		now = time.Now
	}
	return &edgeOpsVerifier{
		secret:  secret,
		now:     now,
		seenIDs: make(map[string]edgeNormalisedEvent),
	}
}

// ServeHTTP mirrors handleOpsEvent in edge/src/ops.ts.
func (v *edgeOpsVerifier) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.TrimSpace(v.secret) == "" {
		http.Error(w, `{"error":{"code":"ops_disabled"}}`, http.StatusServiceUnavailable)
		return
	}

	timestamp := r.Header.Get("x-ops-timestamp")
	signatureHeader := r.Header.Get("x-ops-signature")
	if !edgeTimestampRe.MatchString(timestamp) {
		http.Error(w, `{"error":{"code":"unauthorized","message":"Invalid or missing ops signature"}}`, http.StatusUnauthorized)
		return
	}
	tsNum, err := strconv.ParseInt(timestamp, 10, 64)
	if err != nil {
		http.Error(w, `{"error":{"code":"unauthorized","message":"Invalid or expired ops timestamp"}}`, http.StatusUnauthorized)
		return
	}
	nowSeconds := v.now().Unix()
	diff := nowSeconds - tsNum
	if diff < 0 {
		diff = -diff
	}
	if diff > edgeMaxSkewSeconds {
		http.Error(w, `{"error":{"code":"unauthorized","message":"Invalid or expired ops timestamp"}}`, http.StatusUnauthorized)
		return
	}

	sigHex := edgeShaPrefixRe.ReplaceAllString(signatureHeader, "")
	if !edgeHex64Re.MatchString(sigHex) {
		http.Error(w, `{"error":{"code":"unauthorized","message":"Invalid or missing ops signature"}}`, http.StatusUnauthorized)
		return
	}
	sigBytes, err := hex.DecodeString(sigHex)
	if err != nil || len(sigBytes) != 32 {
		http.Error(w, `{"error":{"code":"unauthorized","message":"Invalid or missing ops signature"}}`, http.StatusUnauthorized)
		return
	}

	raw, tooLarge, err := readCapped(r.Body, edgeMaxBodyBytes)
	if tooLarge {
		http.Error(w, `{"error":{"code":"payload_too_large","message":"Ops payload exceeds 1 MB"}}`, http.StatusRequestEntityTooLarge)
		return
	}
	if err != nil {
		http.Error(w, `{"error":{"code":"bad_body"}}`, http.StatusBadRequest)
		return
	}

	prefixedMAC := hmac.New(sha256.New, []byte(v.secret))
	_, _ = prefixedMAC.Write([]byte(timestamp + "."))
	_, _ = prefixedMAC.Write(raw)
	prefixedValid := hmac.Equal(sigBytes, prefixedMAC.Sum(nil))

	rawMAC := hmac.New(sha256.New, []byte(v.secret))
	_, _ = rawMAC.Write(raw)
	rawValid := hmac.Equal(sigBytes, rawMAC.Sum(nil))

	v.mu.Lock()
	v.lastPrefixedValid = prefixedValid
	v.lastRawValid = rawValid
	v.mu.Unlock()

	if !prefixedValid && !rawValid {
		http.Error(w, `{"error":{"code":"unauthorized","message":"Invalid or missing ops signature"}}`, http.StatusUnauthorized)
		return
	}

	encoding := strings.ToLower(strings.TrimSpace(r.Header.Get("content-encoding")))
	if encoding == "" {
		encoding = "identity"
	}
	var plain []byte
	switch encoding {
	case "gzip":
		gr, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			http.Error(w, `{"error":{"code":"bad_gzip"}}`, http.StatusBadRequest)
			return
		}
		var gzTooLarge bool
		plain, gzTooLarge, err = readCapped(gr, edgeMaxBodyBytes)
		_ = gr.Close()
		if gzTooLarge {
			http.Error(w, `{"error":{"code":"payload_too_large","message":"Decompressed ops payload exceeds 1 MB"}}`, http.StatusRequestEntityTooLarge)
			return
		}
		if err != nil {
			http.Error(w, `{"error":{"code":"bad_gzip"}}`, http.StatusBadRequest)
			return
		}
	case "identity":
		plain = raw
	default:
		http.Error(w, `{"error":{"code":"unsupported_encoding"}}`, http.StatusUnsupportedMediaType)
		return
	}

	var parsed any
	if err := json.Unmarshal(plain, &parsed); err != nil {
		http.Error(w, `{"error":{"code":"invalid_json"}}`, http.StatusBadRequest)
		return
	}

	seedSum := sha256.Sum256(plain)
	seed := hex.EncodeToString(seedSum[:])
	events, ok := edgeNormaliseEvents(parsed, seed)
	if !ok {
		http.Error(w, `{"error":{"code":"invalid_payload"}}`, http.StatusBadRequest)
		return
	}

	v.mu.Lock()
	v.lastNormalisedList = events
	accepted := 0
	var inserted []edgeNormalisedEvent
	for _, ev := range events {
		if _, exists := v.seenIDs[ev.ID]; !exists {
			v.seenIDs[ev.ID] = ev
			accepted++
			inserted = append(inserted, ev)
		}
	}
	v.mu.Unlock()

	resp := edgeOpsResponse{
		Accepted:   accepted,
		Duplicates: len(events) - accepted,
	}
	for _, ev := range inserted {
		resp.Events = append(resp.Events, struct {
			ID     string `json:"id"`
			Type   string `json:"type"`
			Source string `json:"source"`
		}{ID: ev.ID, Type: ev.Type, Source: ev.Source})
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(resp)
}

func readCapped(r io.Reader, max int) ([]byte, bool, error) {
	b, err := io.ReadAll(io.LimitReader(r, int64(max)+1))
	if err != nil {
		return nil, false, err
	}
	if len(b) > max {
		return nil, true, nil
	}
	return b, false, nil
}

func edgeNormaliseEvents(parsed any, seed string) ([]edgeNormalisedEvent, bool) {
	var rawList []any
	if rec, ok := parsed.(map[string]any); ok {
		if list, ok := rec["events"].([]any); ok {
			rawList = list
		} else {
			rawList = []any{parsed}
		}
	} else {
		rawList = []any{parsed}
	}
	if len(rawList) == 0 {
		return []edgeNormalisedEvent{}, true
	}
	if len(rawList) > 500 {
		return nil, false
	}

	out := make([]edgeNormalisedEvent, 0, len(rawList))
	for i, item := range rawList {
		raw, ok := item.(map[string]any)
		if !ok {
			return nil, false
		}
		evType := "event"
		if s, ok := raw["type"].(string); ok && strings.TrimSpace(s) != "" {
			evType = clipLen(strings.TrimSpace(s), 100)
		} else if s, ok := raw["kind"].(string); ok && strings.TrimSpace(s) != "" {
			evType = clipLen(strings.TrimSpace(s), 100)
		}
		id := "ops_" + seed[:40] + "_" + strconv.Itoa(i)
		if s, ok := raw["id"].(string); ok && strings.TrimSpace(s) != "" {
			id = clipLen(strings.TrimSpace(s), 200)
		}
		var source string
		if s, ok := raw["source"].(string); ok {
			source = clipLen(strings.TrimSpace(s), 200)
		}
		payload, hasPayload := raw["payload"]
		if !hasPayload {
			payload = raw
		}
		out = append(out, edgeNormalisedEvent{
			ID:      id,
			Type:    evType,
			Source:  source,
			Payload: payload,
		})
	}
	return out, true
}

// TestContractOpsIngestBridgeToEdge sends real events through Bridge and
// verifies them with the line-by-line Go mirror of edge/src/ops.ts.
func TestContractOpsIngestBridgeToEdge(t *testing.T) {
	const opsSecret = "fake-contract-ops-secret-0123456789"
	fixedNow := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)

	verifier := newEdgeOpsVerifier(opsSecret, func() time.Time { return fixedNow })
	gotReq := make(chan struct{}, 2)

	var (
		mu          sync.Mutex
		capturedRaw []byte
		capturedTS  string
		capturedSig string
		capturedEnc string
	)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/ops/events":
			raw, _ := io.ReadAll(r.Body)
			mu.Lock()
			capturedRaw = raw
			capturedTS = r.Header.Get(HeaderOpsTimestamp)
			capturedSig = r.Header.Get(HeaderOpsSignature)
			capturedEnc = r.Header.Get("Content-Encoding")
			mu.Unlock()
			r.Body = io.NopCloser(bytes.NewReader(raw))
			verifier.ServeHTTP(w, r)
			select {
			case gotReq <- struct{}{}:
			default:
			}
		case r.Method == http.MethodPost && r.URL.Path == "/v1/presence":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/inbox/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	bridge := New(Config{
		CloudURL:          ts.URL,
		Token:             "fake-contract-bearer-token",
		OpsSecret:         opsSecret,
		Handle:            "@builder-1",
		MachineID:         "workstation-1",
		HeartbeatInterval: time.Hour,
		FlushInterval:     20 * time.Millisecond,
		MaxBatchSize:      10,
		QueueSize:         16,
		ReconnectInitial:  time.Hour,
		ReconnectMax:      time.Hour,
	}, Options{
		Logger: discardLogger(),
		Now:    func() time.Time { return fixedNow },
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bridge.Start(ctx)
	defer bridge.Stop()

	bridge.Enqueue(
		[]store.Event{
			{
				Seq:     10,
				TS:      fixedNow.UnixMilli(),
				Source:  "claude",
				Session: "s-contract",
				Kind:    fold.KindToolStart,
				Body:    json.RawMessage(`{"tool":"Bash","command":"API_KEY=sk-123456789012345678901234 go test"}`),
			},
			{
				Seq:     11,
				TS:      fixedNow.UnixMilli() + 100,
				Source:  "opencode",
				Session: "s-contract-2",
				Kind:    fold.KindAttention,
				Body:    json.RawMessage(`{"reason":"permission"}`),
			},
		},
		[]fold.Session{{ID: "s-contract", Source: "claude", Repo: "snxwboard", Status: fold.StatusRunning}},
	)

	select {
	case <-gotReq:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for bridge to send ops batch to edge verifier")
	}

	verifier.mu.Lock()
	prefixedValid := verifier.lastPrefixedValid
	events := append([]edgeNormalisedEvent(nil), verifier.lastNormalisedList...)
	seenCount := len(verifier.seenIDs)
	verifier.mu.Unlock()

	if !prefixedValid {
		t.Fatal("edge verifier did not validate preferred timestamp-prefixed HMAC signature")
	}
	if seenCount != 2 || len(events) != 2 {
		t.Fatalf("seen=%d len=%d, want 2", seenCount, len(events))
	}
	if events[0].Type != fold.KindToolStart || events[0].Source != "claude" {
		t.Fatalf("event[0] normalised = %+v", events[0])
	}
	if events[1].Type != fold.KindAttention || events[1].Source != "opencode" {
		t.Fatalf("event[1] normalised = %+v", events[1])
	}
	payloadJSON, _ := json.Marshal(events[0].Payload)
	if strings.Contains(string(payloadJSON), "sk-123456789012345678901234") || !strings.Contains(string(payloadJSON), "[redacted]") {
		t.Fatalf("event[0] payload not redacted: %s", payloadJSON)
	}

	// Capture wire request for contract tamper, stale-timestamp, and replay checks.
	mu.Lock()
	wireRaw := append([]byte(nil), capturedRaw...)
	wireTS := capturedTS
	wireSig := capturedSig
	wireEnc := capturedEnc
	mu.Unlock()

	sendRaw := func(v *edgeOpsVerifier, body []byte, tsHeader, sigHeader, encHeader string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/v1/ops/events", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if encHeader != "" {
			req.Header.Set("Content-Encoding", encHeader)
		}
		if tsHeader != "" {
			req.Header.Set(HeaderOpsTimestamp, tsHeader)
		}
		if sigHeader != "" {
			req.Header.Set(HeaderOpsSignature, sigHeader)
		}
		rec := httptest.NewRecorder()
		v.ServeHTTP(rec, req)
		return rec
	}

	t.Run("tampered body rejected with 401", func(t *testing.T) {
		tampered := append([]byte(nil), wireRaw...)
		tampered[len(tampered)-1] ^= 0xff
		rec := sendRaw(verifier, tampered, wireTS, wireSig, wireEnc)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("tampered wire body status = %d, want 401 (body=%s)", rec.Code, rec.Body)
		}
	})

	t.Run("stale past timestamp rejected with 401", func(t *testing.T) {
		laterVerifier := newEdgeOpsVerifier(opsSecret, func() time.Time {
			return fixedNow.Add(301 * time.Second)
		})
		rec := sendRaw(laterVerifier, wireRaw, wireTS, wireSig, wireEnc)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("stale past timestamp status = %d, want 401", rec.Code)
		}
	})

	t.Run("stale future timestamp rejected with 401", func(t *testing.T) {
		earlierVerifier := newEdgeOpsVerifier(opsSecret, func() time.Time {
			return fixedNow.Add(-301 * time.Second)
		})
		rec := sendRaw(earlierVerifier, wireRaw, wireTS, wireSig, wireEnc)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("stale future timestamp status = %d, want 401", rec.Code)
		}
	})

	t.Run("replay with swapped timestamp rejected with 401", func(t *testing.T) {
		freshTS := strconv.FormatInt(fixedNow.Add(10*time.Second).Unix(), 10)
		freshVerifier := newEdgeOpsVerifier(opsSecret, func() time.Time {
			return fixedNow.Add(10 * time.Second)
		})
		rec := sendRaw(freshVerifier, wireRaw, freshTS, wireSig, wireEnc)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("timestamp-swapped replay status = %d, want 401", rec.Code)
		}
	})

	t.Run("replay inside window is idempotent with 0 accepted and 2 duplicates", func(t *testing.T) {
		rec := sendRaw(verifier, wireRaw, wireTS, wireSig, wireEnc)
		if rec.Code != http.StatusOK {
			t.Fatalf("in-window replay status = %d, want 200 (body=%s)", rec.Code, rec.Body)
		}
		var res edgeOpsResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
			t.Fatalf("decode replay response: %v", err)
		}
		if res.Accepted != 0 || res.Duplicates != 2 {
			t.Fatalf("replay response = %+v, want accepted=0 duplicates=2", res)
		}
	})

	t.Run("oversized body rejected with 413", func(t *testing.T) {
		huge := bytes.Repeat([]byte(" "), edgeMaxBodyBytes+1)
		sig := "sha256=" + SignPayload(opsSecret, wireTS, huge)
		rec := sendRaw(verifier, huge, wireTS, sig, "identity")
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("oversized raw body status = %d, want 413", rec.Code)
		}

		// Gzipped > 1 MiB decompressed payload also rejected with 413.
		var gzBuf bytes.Buffer
		gz := gzip.NewWriter(&gzBuf)
		_, _ = gz.Write(huge)
		_ = gz.Close()
		gzSig := "sha256=" + SignPayload(opsSecret, wireTS, gzBuf.Bytes())
		gzRec := sendRaw(verifier, gzBuf.Bytes(), wireTS, gzSig, "gzip")
		if gzRec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("oversized gzipped body status = %d, want 413", gzRec.Code)
		}
	})
}
