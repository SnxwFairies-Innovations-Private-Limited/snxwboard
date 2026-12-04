// Package cloudsync implements the optional Cloud Sync Bridge for the local
// snxw daemon. It is completely disabled by default (100% local-first) and
// activates only when SNXW_CLOUD_URL, SNXW_CLOUD_TOKEN, SNXW_OPS_SECRET,
// SNXW_HANDLE, and SNXW_MACHINE_ID are all configured.
//
// Outbound traffic is always asynchronous, non-blocking, bounded in memory,
// redacted via internal/redact before compression and signing, gzip-compressed
// for ops batches, and signed with HMAC-SHA256 over "<timestamp>.<rawBody>"
// (x-ops-timestamp, x-ops-signature: sha256=<hex>). Network or cloud failures
// back off and never block local agents.
package cloudsync

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/snxwfairies/snxwboard/internal/fold"
	"github.com/snxwfairies/snxwboard/internal/redact"
	"github.com/snxwfairies/snxwboard/internal/store"
)

const (
	// HeaderOpsTimestamp carries the Unix epoch seconds used in replay checks
	// and bound into the HMAC-SHA256 signature input.
	HeaderOpsTimestamp = "x-ops-timestamp"
	// HeaderOpsSignature carries "sha256=<hex>" HMAC-SHA256 over
	// "<timestamp>." + exact raw wire bytes.
	HeaderOpsSignature = "x-ops-signature"

	maxOpsBatchEvents = 500
	maxOpsBodyBytes   = 1024 * 1024

	defaultHeartbeatInterval = 15 * time.Second
	defaultFlushInterval     = 2 * time.Second
	defaultMaxBatchSize      = 50
	defaultQueueSize         = 512
	defaultMaxRetryAttempts  = 5
	defaultDropLogInterval   = 10 * time.Second
	defaultReconnectInitial  = 1 * time.Second
	defaultReconnectMax      = 30 * time.Second
	defaultHTTPTimeout       = 10 * time.Second
)

// Config holds the environment configuration for the Cloud Sync Bridge.
type Config struct {
	CloudURL  string
	Token     string
	OpsSecret string
	Handle    string
	MachineID string

	HeartbeatInterval time.Duration
	FlushInterval     time.Duration
	MaxBatchSize      int
	QueueSize         int
	MaxRetryAttempts  int
	DropLogInterval   time.Duration
	ReconnectInitial  time.Duration
	ReconnectMax      time.Duration
}

// ConfigFromEnv loads cloud sync settings from environment variables.
func ConfigFromEnv() Config {
	return Config{
		CloudURL:  strings.TrimSpace(os.Getenv("SNXW_CLOUD_URL")),
		Token:     strings.TrimSpace(os.Getenv("SNXW_CLOUD_TOKEN")),
		OpsSecret: strings.TrimSpace(os.Getenv("SNXW_OPS_SECRET")),
		Handle:    strings.TrimSpace(os.Getenv("SNXW_HANDLE")),
		MachineID: strings.TrimSpace(os.Getenv("SNXW_MACHINE_ID")),
	}
}

// Enabled reports whether all five required cloud sync variables are set.
// When false, the daemon runs 100% local-first with zero cloud traffic.
func (c Config) Enabled() bool {
	return strings.TrimSpace(c.CloudURL) != "" &&
		strings.TrimSpace(c.Token) != "" &&
		strings.TrimSpace(c.OpsSecret) != "" &&
		strings.TrimSpace(c.Handle) != "" &&
		strings.TrimSpace(c.MachineID) != ""
}

// Options wires the Bridge to local daemon state and HTTP clients.
type Options struct {
	// Sessions returns the current folded sessions for presence heartbeats.
	Sessions func(ctx context.Context) ([]fold.Session, error)
	// Ingest persists an inbound cloud message into local SQLite / fold engine.
	Ingest func(ctx context.Context, ev store.Event) error
	// HTTPClient is used for short-lived POST requests (presence, ops events, ack).
	HTTPClient *http.Client
	// StreamClient is used for long-lived GET /v1/inbox/stream SSE connections.
	StreamClient *http.Client
	Logger       *slog.Logger
	Now          func() time.Time
}

// OutboundItem is one folded event + optional session snapshot queued for sync.
type OutboundItem struct {
	Event   store.Event   `json:"event"`
	Session *fold.Session `json:"session,omitempty"`
}

// OpsEventEnvelope is the gzip-compressed JSON batch envelope posted to
// POST /v1/ops/events, matching the hosted control plane contract.
type OpsEventEnvelope struct {
	Events []OpsEvent `json:"events"`
}

// OpsEvent is one redacted ops event inside an outbound batch envelope.
// Field names match edge/src/ops.ts normaliseEvents (id, type, source, payload).
type OpsEvent struct {
	ID      string          `json:"id,omitempty"`
	Type    string          `json:"type"`
	Source  string          `json:"source"`
	Payload json.RawMessage `json:"payload"`
}

// PresencePayload is the JSON body posted to POST /v1/presence, matching
// edge/src/index.ts and edge/src/hub.ts.
type PresencePayload struct {
	Handle       string `json:"handle"`
	MachineID    string `json:"machine_id"`
	Status       string `json:"status"`
	Repo         string `json:"repo,omitempty"`
	Branch       string `json:"branch,omitempty"`
	ActiveCardID string `json:"active_card_id,omitempty"`
}

// InboxMessage is the JSON payload delivered on GET /v1/inbox/stream.
// It matches edge/src/hub.ts messageData frames (seq, id, thread_id, card_id,
// from_handle, to_handle, command, body, status, created_at).
type InboxMessage struct {
	ID         string          `json:"id"`
	Seq        int64           `json:"seq,omitempty"`
	ThreadID   string          `json:"thread_id,omitempty"`
	CardID     string          `json:"card_id,omitempty"`
	FromHandle string          `json:"from_handle,omitempty"`
	ToHandle   string          `json:"to_handle,omitempty"`
	Command    string          `json:"command,omitempty"`
	Status     string          `json:"status,omitempty"`
	CreatedAt  string          `json:"created_at,omitempty"`
	UpdatedAt  string          `json:"updated_at,omitempty"`
	Body       json.RawMessage `json:"body,omitempty"`

	// Optional fields for custom frames.
	Type    string `json:"type,omitempty"`
	From    string `json:"from,omitempty"`
	To      string `json:"to,omitempty"`
	Session string `json:"session,omitempty"`
	Text    string `json:"text,omitempty"`
}

// Bridge runs the optional asynchronous outbound publisher and inbound SSE
// inbox drainer for the local daemon.
type Bridge struct {
	cfg          Config
	baseURL      string
	handle       string
	machineID    string
	sessionsFn   func(ctx context.Context) ([]fold.Session, error)
	ingestFn     func(ctx context.Context, ev store.Event) error
	httpClient   *http.Client
	streamClient *http.Client
	log          *slog.Logger
	now          func() time.Time

	outbox    chan OutboundItem
	startOnce sync.Once
	cancel    context.CancelFunc
	wg        sync.WaitGroup

	mu          sync.Mutex
	lastEventID string

	dropMu          sync.Mutex
	droppedSinceLog int
	lastDropLog     time.Time
}

// New constructs a Bridge when cfg.Enabled() is true. If cfg is not enabled,
// New returns nil so callers can safely skip cloud sync.
func New(cfg Config, opts Options) *Bridge {
	if !cfg.Enabled() {
		return nil
	}
	if cfg.HeartbeatInterval <= 0 {
		cfg.HeartbeatInterval = defaultHeartbeatInterval
	}
	if cfg.FlushInterval <= 0 {
		cfg.FlushInterval = defaultFlushInterval
	}
	if cfg.MaxBatchSize <= 0 {
		cfg.MaxBatchSize = defaultMaxBatchSize
	}
	if cfg.MaxBatchSize > maxOpsBatchEvents {
		cfg.MaxBatchSize = maxOpsBatchEvents
	}
	if cfg.QueueSize <= 0 {
		cfg.QueueSize = defaultQueueSize
	}
	if cfg.MaxRetryAttempts <= 0 {
		cfg.MaxRetryAttempts = defaultMaxRetryAttempts
	}
	if cfg.DropLogInterval <= 0 {
		cfg.DropLogInterval = defaultDropLogInterval
	}
	if cfg.ReconnectInitial <= 0 {
		cfg.ReconnectInitial = defaultReconnectInitial
	}
	if cfg.ReconnectMax <= 0 {
		cfg.ReconnectMax = defaultReconnectMax
	}
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: defaultHTTPTimeout}
	}
	if opts.StreamClient == nil {
		opts.StreamClient = &http.Client{}
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}

	return &Bridge{
		cfg:          cfg,
		baseURL:      strings.TrimRight(strings.TrimSpace(cfg.CloudURL), "/"),
		handle:       normalizeHandle(cfg.Handle),
		machineID:    clipLen(strings.TrimSpace(cfg.MachineID), 200),
		sessionsFn:   opts.Sessions,
		ingestFn:     opts.Ingest,
		httpClient:   opts.HTTPClient,
		streamClient: opts.StreamClient,
		log:          opts.Logger,
		now:          opts.Now,
		outbox:       make(chan OutboundItem, cfg.QueueSize),
	}
}

// SignPayload computes the hex-encoded HMAC-SHA256 signature over
// "<timestamp>." + body using secret, matching edge/src/ops.ts.
func SignPayload(secret, timestamp string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(timestamp))
	_, _ = mac.Write([]byte{'.'})
	_, _ = mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

// Start launches the heartbeat, outbound batcher, and inbound SSE drainer
// goroutines in the background. Safe to call on a nil Bridge (no-op).
func (b *Bridge) Start(ctx context.Context) {
	if b == nil {
		return
	}
	b.startOnce.Do(func() {
		runCtx, cancel := context.WithCancel(ctx)
		b.cancel = cancel
		b.wg.Add(3)
		go func() {
			defer b.wg.Done()
			b.heartbeatLoop(runCtx)
		}()
		go func() {
			defer b.wg.Done()
			b.outboundLoop(runCtx)
		}()
		go func() {
			defer b.wg.Done()
			b.inboundLoop(runCtx)
		}()
	})
}

// Stop cancels all background goroutines and waits for them to exit.
// Safe to call on a nil Bridge.
func (b *Bridge) Stop() {
	if b == nil {
		return
	}
	if b.cancel != nil {
		b.cancel()
	}
	b.wg.Wait()
}

// Enqueue queues a flushed batch of events and their folded sessions for
// asynchronous cloud delivery. It never blocks; if the outbox is full, the
// oldest queued items are dropped first with a rate-limited counted warning
// so local agents are never slowed down.
func (b *Bridge) Enqueue(events []store.Event, sessions []fold.Session) {
	if b == nil || len(events) == 0 {
		return
	}
	byID := make(map[string]fold.Session, len(sessions))
	for _, s := range sessions {
		byID[s.ID] = s
	}
	dropped := 0
	for _, ev := range events {
		item := OutboundItem{Event: ev}
		key := ev.Session
		if key == "" {
			key = ev.Source
		}
		if s, ok := byID[key]; ok {
			copySess := s
			item.Session = &copySess
		}
		select {
		case b.outbox <- item:
		default:
			select {
			case <-b.outbox:
				dropped++
			default:
			}
			select {
			case b.outbox <- item:
			default:
				dropped++
			}
		}
	}
	if dropped > 0 {
		b.recordDropped(dropped, "outbox_full")
	}
}

func (b *Bridge) recordDropped(n int, reason string) {
	if n <= 0 {
		return
	}
	now := b.now()
	b.dropMu.Lock()
	b.droppedSinceLog += n
	var emitCount int
	if b.lastDropLog.IsZero() || now.Sub(b.lastDropLog) >= b.cfg.DropLogInterval {
		emitCount = b.droppedSinceLog
		b.droppedSinceLog = 0
		b.lastDropLog = now
	}
	b.dropMu.Unlock()
	if emitCount > 0 {
		b.log.Warn("cloud sync dropped outbound ops events", "dropped", emitCount, "reason", reason)
	}
}

// LastEventID returns the most recently observed numeric SSE event ID from the
// cloud inbox stream.
func (b *Bridge) LastEventID() string {
	if b == nil {
		return ""
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.lastEventID
}

func (b *Bridge) setLastEventID(id string) {
	if !isNonNegativeInt(id) {
		return
	}
	b.mu.Lock()
	b.lastEventID = id
	b.mu.Unlock()
}

func (b *Bridge) heartbeatLoop(ctx context.Context) {
	backoff := time.Duration(0)
	for {
		if ctx.Err() != nil {
			return
		}
		err := b.sendPresence(ctx)
		if ctx.Err() != nil {
			return
		}
		wait := b.cfg.HeartbeatInterval
		if err != nil {
			b.log.Warn("cloud presence post failed", "err", err)
			if backoff == 0 {
				backoff = b.cfg.ReconnectInitial
			} else {
				backoff *= 2
				if backoff > b.cfg.ReconnectMax {
					backoff = b.cfg.ReconnectMax
				}
			}
			if backoff > wait {
				wait = backoff
			}
		} else {
			backoff = 0
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func (b *Bridge) sendPresence(ctx context.Context) error {
	var sessions []fold.Session
	if b.sessionsFn != nil {
		s, err := b.sessionsFn(ctx)
		if err != nil {
			b.log.Debug("cloud presence snapshot failed", "err", err)
		} else {
			sessions = s
		}
	}
	payload := derivePresence(b.handle, b.machineID, sessions)
	return b.postBearerJSON(ctx, "/v1/presence", payload)
}

func derivePresence(handle, machineID string, sessions []fold.Session) PresencePayload {
	status := "online"
	var primary *fold.Session
	for i := range sessions {
		s := &sessions[i]
		switch s.Status {
		case fold.StatusWaiting:
			status = "waiting_for_you"
		case fold.StatusRunning:
			if status != "waiting_for_you" {
				status = "running"
			}
		}
		if primary == nil || sessionPriority(s, primary) {
			primary = s
		}
	}
	p := PresencePayload{
		Handle:    handle,
		MachineID: machineID,
		Status:    status,
	}
	if primary != nil {
		p.Repo = clipLen(strings.TrimSpace(primary.Repo), 500)
		p.Branch = clipLen(strings.TrimSpace(primary.Branch), 500)
	}
	return p
}

func sessionPriority(cand, curr *fold.Session) bool {
	candActive := cand.Status == fold.StatusWaiting || cand.Status == fold.StatusRunning
	currActive := curr.Status == fold.StatusWaiting || curr.Status == fold.StatusRunning
	if candActive != currActive {
		return candActive
	}
	return cand.UpdatedAt > curr.UpdatedAt
}

func (b *Bridge) toOpsEvent(item OutboundItem) OpsEvent {
	eventType := clipLen(strings.TrimSpace(item.Event.Kind), 100)
	if eventType == "" {
		eventType = "event"
	}
	source := clipLen(strings.TrimSpace(item.Event.Source), 200)
	if source == "" {
		source = "daemon"
	}
	sessionID := strings.TrimSpace(item.Event.Session)
	if sessionID == "" {
		sessionID = source
	}
	ts := item.Event.TS
	if ts == 0 {
		ts = b.now().UnixMilli()
	}

	body := item.Event.Body
	if len(body) == 0 || !json.Valid(body) {
		body = json.RawMessage("{}")
	}

	payloadMap := map[string]any{
		"machine_id": b.machineID,
		"handle":     b.handle,
		"session_id": sessionID,
		"ts":         ts,
		"body":       body,
	}
	if item.Session != nil {
		payloadMap["session"] = item.Session
	}
	rawPayload, err := json.Marshal(payloadMap)
	if err != nil {
		rawPayload = []byte("{}")
	}
	redactedPayload := redact.Redact(json.RawMessage(rawPayload))

	var id string
	if item.Event.Seq > 0 {
		id = clipLen(fmt.Sprintf("snxw_%s_%d_%d", b.machineID, item.Event.Seq, ts), 200)
	}

	return OpsEvent{
		ID:      id,
		Type:    eventType,
		Source:  source,
		Payload: redactedPayload,
	}
}

type pendingOpsEvent struct {
	ev       OpsEvent
	attempts int
}

func (b *Bridge) outboundLoop(ctx context.Context) {
	ticker := time.NewTicker(b.cfg.FlushInterval)
	defer ticker.Stop()

	pending := make([]pendingOpsEvent, 0, b.cfg.MaxBatchSize)
	backoff := time.Duration(0)
	var nextAllowed time.Time

	trimPending := func() {
		if excess := len(pending) - b.cfg.QueueSize; excess > 0 {
			pending = append(pending[:0], pending[excess:]...)
			b.recordDropped(excess, "queue_full")
		}
	}

	flush := func() {
		for len(pending) > 0 {
			if ctx.Err() != nil {
				return
			}
			if !nextAllowed.IsZero() && b.now().Before(nextAllowed) {
				return
			}
			n := len(pending)
			if n > b.cfg.MaxBatchSize {
				n = b.cfg.MaxBatchSize
			}
			chunk := make([]pendingOpsEvent, n)
			copy(chunk, pending[:n])
			rest := pending[n:]

			unsent, err := b.sendPendingOpsEvents(ctx, chunk)
			if err != nil {
				if ctx.Err() == nil {
					b.log.Warn("cloud ops events post failed", "count", len(unsent), "err", err)
				}
				kept := make([]pendingOpsEvent, 0, len(unsent))
				exhausted := 0
				for _, it := range unsent {
					if it.attempts >= b.cfg.MaxRetryAttempts {
						exhausted++
						continue
					}
					kept = append(kept, it)
				}
				if exhausted > 0 {
					b.recordDropped(exhausted, "max_retries")
				}
				rebuilt := make([]pendingOpsEvent, 0, len(kept)+len(rest))
				rebuilt = append(rebuilt, kept...)
				rebuilt = append(rebuilt, rest...)
				pending = rebuilt
				trimPending()

				if backoff == 0 {
					backoff = b.cfg.ReconnectInitial
				} else {
					backoff *= 2
					if backoff > b.cfg.ReconnectMax {
						backoff = b.cfg.ReconnectMax
					}
				}
				nextAllowed = b.now().Add(backoff)
				return
			}

			remaining := make([]pendingOpsEvent, len(rest))
			copy(remaining, rest)
			pending = remaining
			backoff = 0
			nextAllowed = time.Time{}
		}
	}

	for {
		select {
		case item := <-b.outbox:
			pending = append(pending, pendingOpsEvent{ev: b.toOpsEvent(item)})
			for draining := true; draining; {
				select {
				case next := <-b.outbox:
					pending = append(pending, pendingOpsEvent{ev: b.toOpsEvent(next)})
				default:
					draining = false
				}
			}
			trimPending()
			if (nextAllowed.IsZero() || !b.now().Before(nextAllowed)) && len(pending) >= b.cfg.MaxBatchSize {
				flush()
			}
		case <-ticker.C:
			flush()
		case <-ctx.Done():
			return
		}
	}
}

// sendPendingOpsEvents splits items as needed to satisfy the edge's 500-event
// and 1 MiB decompressed/compressed body limits (as well as HTTP 413), redacts
// before signing, gzips, signs "<timestamp>.<rawWireBytes>", and POSTs to
// /v1/ops/events. On transient errors (network/timeout, 5xx, 408, 429) it
// returns the unsent tail (with attempts incremented on items actually posted)
// so outboundLoop can retry the exact same event IDs after backoff. Permanent
// 4xx rejections (400, single-event 413, etc.) are dropped with a rate-limited
// counted warning and are not retried.
func (b *Bridge) sendPendingOpsEvents(ctx context.Context, items []pendingOpsEvent) ([]pendingOpsEvent, error) {
	if len(items) == 0 {
		return nil, nil
	}
	if len(items) > maxOpsBatchEvents {
		return b.sendSplitPending(ctx, items, maxOpsBatchEvents)
	}

	events := make([]OpsEvent, len(items))
	for i, it := range items {
		events[i] = it.ev
	}
	raw, err := json.Marshal(OpsEventEnvelope{Events: events})
	if err != nil {
		b.recordDropped(len(items), "marshal_error")
		return nil, nil
	}
	// Always pass the complete outbound JSON through internal/redact BEFORE
	// compressing and BEFORE signing.
	redacted := []byte(redact.Redact(json.RawMessage(raw)))
	if len(redacted) > maxOpsBodyBytes {
		if len(items) == 1 {
			b.recordDropped(1, "oversized_event")
			return nil, nil
		}
		return b.sendSplitPending(ctx, items, len(items)/2)
	}

	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	if _, err := gz.Write(redacted); err != nil {
		_ = gz.Close()
		b.recordDropped(len(items), "gzip_error")
		return nil, nil
	}
	if err := gz.Close(); err != nil {
		b.recordDropped(len(items), "gzip_error")
		return nil, nil
	}
	wireBytes := buf.Bytes()
	if len(wireBytes) > maxOpsBodyBytes {
		if len(items) == 1 {
			b.recordDropped(1, "oversized_event")
			return nil, nil
		}
		return b.sendSplitPending(ctx, items, len(items)/2)
	}

	ts := strconv.FormatInt(b.now().Unix(), 10)
	sig := SignPayload(b.cfg.OpsSecret, ts, wireBytes)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.baseURL+"/v1/ops/events", bytes.NewReader(wireBytes))
	if err != nil {
		return bumpAttempts(items), err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Content-Encoding", "gzip")
	req.Header.Set(HeaderOpsTimestamp, ts)
	req.Header.Set(HeaderOpsSignature, "sha256="+sig)

	resp, err := b.httpClient.Do(req)
	if err != nil {
		return bumpAttempts(items), err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil, nil
	}
	if resp.StatusCode == http.StatusRequestEntityTooLarge {
		if len(items) == 1 {
			b.recordDropped(1, "http_413")
			return nil, nil
		}
		return b.sendSplitPending(ctx, items, len(items)/2)
	}
	if resp.StatusCode >= 400 && resp.StatusCode < 500 &&
		resp.StatusCode != http.StatusRequestTimeout &&
		resp.StatusCode != http.StatusTooManyRequests {
		b.recordDropped(len(items), fmt.Sprintf("http_%d", resp.StatusCode))
		return nil, nil
	}
	return bumpAttempts(items), fmt.Errorf("POST /v1/ops/events: unexpected status %s", resp.Status)
}

func (b *Bridge) sendSplitPending(ctx context.Context, items []pendingOpsEvent, splitAt int) ([]pendingOpsEvent, error) {
	left := items[:splitAt]
	right := items[splitAt:]
	rem, err := b.sendPendingOpsEvents(ctx, left)
	if err != nil {
		out := make([]pendingOpsEvent, 0, len(rem)+len(right))
		out = append(out, rem...)
		out = append(out, right...)
		return out, err
	}
	return b.sendPendingOpsEvents(ctx, right)
}

func bumpAttempts(items []pendingOpsEvent) []pendingOpsEvent {
	out := make([]pendingOpsEvent, len(items))
	copy(out, items)
	for i := range out {
		out[i].attempts++
	}
	return out
}

// sendOpsEvents is a convenience wrapper used by contract tests and callers
// sending a slice of OpsEvent directly.
func (b *Bridge) sendOpsEvents(ctx context.Context, events []OpsEvent) error {
	if len(events) == 0 {
		return nil
	}
	items := make([]pendingOpsEvent, len(events))
	for i, ev := range events {
		items[i] = pendingOpsEvent{ev: ev}
	}
	_, err := b.sendPendingOpsEvents(ctx, items)
	return err
}

// postBearerJSON marshals v, redacts it via internal/redact, and POSTs it to
// baseURL + path with Authorization: Bearer <token>.
func (b *Bridge) postBearerJSON(ctx context.Context, path string, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return fmt.Errorf("marshal %s: %w", path, err)
	}
	wireBytes := []byte(redact.Redact(json.RawMessage(raw)))

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.baseURL+path, bytes.NewReader(wireBytes))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+b.cfg.Token)

	resp, err := b.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("POST %s: unexpected status %s", path, resp.Status)
	}
	return nil
}

func (b *Bridge) inboundLoop(ctx context.Context) {
	backoff := b.cfg.ReconnectInitial
	for {
		if ctx.Err() != nil {
			return
		}
		resetBackoff, err := b.drainInboxOnce(ctx)
		if ctx.Err() != nil {
			return
		}
		if resetBackoff {
			backoff = b.cfg.ReconnectInitial
		}
		if err != nil {
			b.log.Warn("cloud inbox stream disconnected", "err", err, "retry_in", backoff)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if !resetBackoff || err != nil {
			backoff *= 2
			if backoff > b.cfg.ReconnectMax {
				backoff = b.cfg.ReconnectMax
			}
		}
	}
}

func (b *Bridge) drainInboxOnce(ctx context.Context) (bool, error) {
	endpoint := b.baseURL + "/v1/inbox/stream?handle=" + url.QueryEscape(b.handle)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("Authorization", "Bearer "+b.cfg.Token)
	req.Header.Set("Accept", "text/event-stream")
	if lastID := b.LastEventID(); lastID != "" {
		req.Header.Set("Last-Event-ID", lastID)
	}

	resp, err := b.streamClient.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return false, fmt.Errorf("GET /v1/inbox/stream: status %s", resp.Status)
	}

	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 0, 64<<10), 4<<20)

	var (
		frameID    string
		frameEvent string
		dataLines  []string
		progressed bool
	)
	dispatch := func() error {
		if len(dataLines) > 0 {
			payload := strings.Join(dataLines, "\n")
			if err := b.handleInboxFrame(ctx, frameID, frameEvent, []byte(payload)); err != nil {
				return err
			}
			if frameID != "" {
				b.setLastEventID(frameID)
				progressed = true
			}
		} else if frameID != "" {
			b.setLastEventID(frameID)
			progressed = true
		}
		frameID = ""
		frameEvent = ""
		dataLines = dataLines[:0]
		return nil
	}

	for sc.Scan() {
		line := strings.TrimRight(sc.Text(), "\r")
		if line == "" {
			if err := dispatch(); err != nil {
				return progressed, err
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		switch {
		case strings.HasPrefix(line, "id:"):
			frameID = strings.TrimSpace(strings.TrimPrefix(line, "id:"))
		case strings.HasPrefix(line, "event:"):
			frameEvent = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		case strings.HasPrefix(line, "data:"):
			val := strings.TrimPrefix(line, "data:")
			val = strings.TrimPrefix(val, " ")
			dataLines = append(dataLines, val)
		}
	}
	if err := dispatch(); err != nil {
		return progressed, err
	}
	if err := sc.Err(); err != nil {
		return progressed, err
	}
	return true, nil
}

// handleInboxFrame returns nil when the frame was processed (or intentionally
// ignored) and the SSE cursor may advance. It returns a non-nil error when
// local ingest fails so the caller stops reading the stream and reconnects
// from the last good Last-Event-ID.
func (b *Bridge) handleInboxFrame(ctx context.Context, frameID, frameEvent string, data []byte) error {
	var msg InboxMessage
	if err := json.Unmarshal(data, &msg); err != nil {
		b.log.Debug("cloud inbox skip invalid json", "err", err)
		return nil
	}
	if msg.ID == "" {
		msg.ID = frameID
	}
	if msg.Type == "" {
		msg.Type = frameEvent
	}
	if !isActionableInboxType(msg.Type) {
		return nil
	}

	from := msg.FromHandle
	if from == "" {
		from = msg.From
	}
	to := msg.ToHandle
	if to == "" {
		to = msg.To
	}

	bodyMap := map[string]any{
		"inbox_id":     msg.ID,
		"message_type": msg.Type,
		"handle":       b.handle,
		"reason":       msg.Type,
	}
	if msg.Seq != 0 {
		bodyMap["seq"] = msg.Seq
	}
	if msg.ThreadID != "" {
		bodyMap["thread_id"] = msg.ThreadID
	}
	if msg.CardID != "" {
		bodyMap["card_id"] = msg.CardID
	}
	if from != "" {
		bodyMap["from"] = from
		bodyMap["from_handle"] = from
	}
	if to != "" {
		bodyMap["to"] = to
		bodyMap["to_handle"] = to
	}
	if msg.Command != "" {
		bodyMap["command"] = msg.Command
	}
	if msg.Status != "" {
		bodyMap["status"] = msg.Status
	}
	if msg.CreatedAt != "" {
		bodyMap["created_at"] = msg.CreatedAt
	}

	text := msg.Text
	if len(msg.Body) > 0 && json.Valid(msg.Body) {
		var bodyStr string
		if err := json.Unmarshal(msg.Body, &bodyStr); err == nil {
			if bodyStr != "" {
				bodyMap["body"] = bodyStr
				if text == "" {
					text = bodyStr
				}
			}
		} else {
			bodyMap["payload"] = json.RawMessage(msg.Body)
		}
	}
	if text != "" {
		bodyMap["message"] = text
	}

	rawBody, err := json.Marshal(bodyMap)
	if err != nil {
		return nil
	}

	session := msg.Session
	if session == "" {
		session = msg.ThreadID
	}
	if session == "" {
		session = msg.CardID
	}
	if session == "" {
		session = b.handle
	}

	evTS := b.now().UnixMilli()
	if msg.CreatedAt != "" {
		if parsed, err := time.Parse(time.RFC3339Nano, msg.CreatedAt); err == nil {
			evTS = parsed.UnixMilli()
		}
	}

	ev := store.Event{
		TS:      evTS,
		Source:  "cloud",
		Session: session,
		Kind:    fold.KindAttention,
		Body:    redact.Redact(rawBody),
	}

	if b.ingestFn != nil {
		if err := b.ingestFn(ctx, ev); err != nil {
			b.log.Warn("cloud inbox local ingest failed", "id", msg.ID, "err", err)
			return fmt.Errorf("local ingest %s: %w", msg.ID, err)
		}
	}

	if msg.ID != "" {
		if err := b.ackMessage(ctx, msg.ID); err != nil && ctx.Err() == nil {
			b.log.Warn("cloud inbox ack failed", "id", msg.ID, "err", err)
		}
	}
	return nil
}

func (b *Bridge) ackMessage(ctx context.Context, id string) error {
	path := "/v1/messages/" + url.PathEscape(id) + "/ack"
	raw, err := json.Marshal(map[string]string{"status": "claimed"})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.baseURL+path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+b.cfg.Token)

	resp, err := b.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	// 409 means the message was already marked done on the control plane.
	if resp.StatusCode == http.StatusConflict || (resp.StatusCode >= 200 && resp.StatusCode < 300) {
		return nil
	}
	return fmt.Errorf("POST %s: unexpected status %s", path, resp.Status)
}

func isActionableInboxType(t string) bool {
	switch strings.ToLower(strings.TrimSpace(t)) {
	case "message", "@mention", "mention", "revise":
		return true
	}
	return false
}

func normalizeHandle(h string) string {
	h = strings.TrimSpace(h)
	if h == "" {
		return ""
	}
	if !strings.HasPrefix(h, "@") {
		return "@" + h
	}
	return h
}

func isNonNegativeInt(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func clipLen(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[:max]
}
