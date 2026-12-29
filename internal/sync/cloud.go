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
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/snxwfairies/snxwboard/internal/config"
	"github.com/snxwfairies/snxwboard/internal/fold"
	"github.com/snxwfairies/snxwboard/internal/redact"
	"github.com/snxwfairies/snxwboard/internal/store"
)

const (
	HeaderOpsTimestamp = "x-ops-timestamp"
	HeaderOpsSignature = "x-ops-signature"

	maxOpsBatchEvents = 500
	maxOpsBodyBytes   = 1024 * 1024

	defaultHeartbeatInterval = 45 * time.Second
	defaultFlushInterval     = 2 * time.Second
	defaultMaxBatchSize      = 50
	defaultQueueSize         = 512
	defaultMaxRetryAttempts  = 5
	defaultDropLogInterval   = 10 * time.Second
	defaultReconnectInitial  = 1 * time.Second
	defaultReconnectMax      = 30 * time.Second
	defaultHTTPTimeout       = 10 * time.Second
)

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

func ConfigFromEnv() Config {
	return Config{
		CloudURL:  strings.TrimSpace(os.Getenv("SNXW_CLOUD_URL")),
		Token:     strings.TrimSpace(os.Getenv("SNXW_CLOUD_TOKEN")),
		OpsSecret: strings.TrimSpace(os.Getenv("SNXW_OPS_SECRET")),
		Handle:    strings.TrimSpace(os.Getenv("SNXW_HANDLE")),
		MachineID: strings.TrimSpace(os.Getenv("SNXW_MACHINE_ID")),
	}
}

func validateCloudURL(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return errors.New("cloud URL is empty")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return errors.New("cloud URL is invalid")
	}
	switch strings.ToLower(parsed.Scheme) {
	case "https":
		return nil
	case "http":
		host := strings.ToLower(strings.Trim(parsed.Hostname(), "[]"))
		if host == "localhost" || host == "127.0.0.1" || host == "::1" {
			return nil
		}
	}
	return errors.New("cloud URL must use https:// (or loopback http://)")
}

func LoadConfig(dir string) Config {
	cfg, _ := LoadConfigWithError(dir)
	return cfg
}

func sameOrigin(a, b string) bool {
	au, err := url.Parse(strings.TrimSpace(a))
	if err != nil || au.Host == "" {
		return false
	}
	bu, err := url.Parse(strings.TrimSpace(b))
	if err != nil || bu.Host == "" {
		return false
	}
	return strings.EqualFold(au.Scheme, bu.Scheme) && strings.EqualFold(au.Host, bu.Host)
}

func originForLog(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return "an unrecognised URL"
	}
	return u.Scheme + "://" + u.Host
}

func LoadConfigWithError(dir string) (Config, error) {
	var (
		file    config.CloudEnv
		fileErr error
	)
	if dir != "" {
		file, fileErr = config.LoadCloudEnv(dir)
	}
	cfg := Config{
		CloudURL:  strings.TrimSpace(file.CloudURL),
		Token:     strings.TrimSpace(file.CloudToken),
		OpsSecret: strings.TrimSpace(file.OpsSecret),
		Handle:    strings.TrimSpace(file.Handle),
		MachineID: strings.TrimSpace(file.MachineID),
	}
	fromEnv := ConfigFromEnv()
	urlFromEnv := fromEnv.CloudURL != ""
	if urlFromEnv {
		cfg.CloudURL = fromEnv.CloudURL
	}
	if fromEnv.Token != "" {
		cfg.Token = fromEnv.Token
	}
	if fromEnv.OpsSecret != "" {
		cfg.OpsSecret = fromEnv.OpsSecret
	}
	if fromEnv.Handle != "" {
		cfg.Handle = fromEnv.Handle
	}
	if fromEnv.MachineID != "" {
		cfg.MachineID = fromEnv.MachineID
	}
	usesFileCredential := (fromEnv.Token == "" && cfg.Token != "") || (fromEnv.OpsSecret == "" && cfg.OpsSecret != "")
	if urlFromEnv && usesFileCredential && !sameOrigin(strings.TrimSpace(file.CloudURL), cfg.CloudURL) {
		err := fmt.Errorf("refusing to use cloud.env credentials for %s: they are saved for %s; set SNXW_CLOUD_TOKEN and SNXW_OPS_SECRET for the new host or run snxw login", originForLog(cfg.CloudURL), originForLog(file.CloudURL))
		return Config{}, errors.Join(fileErr, err)
	}
	if cfg.CloudURL != "" {
		if err := validateCloudURL(cfg.CloudURL); err != nil {
			return Config{}, errors.Join(fileErr, err)
		}
	}
	return cfg, fileErr
}

func (c Config) Enabled() bool {
	return strings.TrimSpace(c.CloudURL) != "" &&
		strings.TrimSpace(c.Token) != "" &&
		strings.TrimSpace(c.OpsSecret) != "" &&
		strings.TrimSpace(c.Handle) != "" &&
		strings.TrimSpace(c.MachineID) != ""
}

type Options struct {
	Sessions        func(ctx context.Context) ([]fold.Session, error)
	Ingest          func(ctx context.Context, ev store.Event) error
	ConnectedAgents func() []string
	HTTPClient      *http.Client
	StreamClient    *http.Client
	Logger          *slog.Logger
	Now             func() time.Time
}

type OutboundItem struct {
	Event   store.Event   `json:"event"`
	Session *fold.Session `json:"session,omitempty"`
}

type OpsEventEnvelope struct {
	Events []OpsEvent `json:"events"`
}

type OpsEvent struct {
	ID      string          `json:"id,omitempty"`
	Type    string          `json:"type"`
	Source  string          `json:"source"`
	Payload json.RawMessage `json:"payload"`
}

type PresencePayload struct {
	Handle          string   `json:"handle"`
	MachineID       string   `json:"machine_id"`
	Status          string   `json:"status"`
	Repo            string   `json:"repo,omitempty"`
	Branch          string   `json:"branch,omitempty"`
	ActiveCardID    string   `json:"active_card_id,omitempty"`
	ConnectedAgents []string `json:"connected_agents,omitempty"`
}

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

	Type    string `json:"type,omitempty"`
	From    string `json:"from,omitempty"`
	To      string `json:"to,omitempty"`
	Session string `json:"session,omitempty"`
	Text    string `json:"text,omitempty"`
}

type Bridge struct {
	cfg               Config
	baseURL           string
	handle            string
	machineID         string
	sessionsFn        func(ctx context.Context) ([]fold.Session, error)
	ingestFn          func(ctx context.Context, ev store.Event) error
	connectedAgentsFn func() []string
	httpClient        *http.Client
	streamClient      *http.Client
	log               *slog.Logger
	now               func() time.Time

	outbox    chan OutboundItem
	startOnce sync.Once
	cancel    context.CancelFunc
	wg        sync.WaitGroup

	mu          sync.Mutex
	lastEventID string

	dropMu          sync.Mutex
	droppedSinceLog int
	lastDropLog     time.Time

	unsent    []pendingOpsEvent
	connected atomic.Bool
}

func applyConfigDefaults(cfg *Config) {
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
}

func nextBackoff(curr, initial, max time.Duration) time.Duration {
	if curr <= 0 {
		return initial
	}
	next := curr * 2
	if next > max {
		return max
	}
	return next
}

func New(cfg Config, opts Options) *Bridge {
	if !cfg.Enabled() {
		return nil
	}
	if err := validateCloudURL(cfg.CloudURL); err != nil {
		return nil
	}
	applyConfigDefaults(&cfg)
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
		cfg:               cfg,
		baseURL:           strings.TrimRight(strings.TrimSpace(cfg.CloudURL), "/"),
		handle:            normalizeHandle(cfg.Handle),
		machineID:         clipLen(strings.TrimSpace(cfg.MachineID), 200),
		sessionsFn:        opts.Sessions,
		ingestFn:          opts.Ingest,
		connectedAgentsFn: opts.ConnectedAgents,
		httpClient:        opts.HTTPClient,
		streamClient:      opts.StreamClient,
		log:               opts.Logger,
		now:               opts.Now,
		outbox:            make(chan OutboundItem, cfg.QueueSize),
	}
}

func SignPayload(secret, timestamp string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(timestamp))
	_, _ = mac.Write([]byte{'.'})
	_, _ = mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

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

func (b *Bridge) Stop() {
	if b == nil {
		return
	}
	if b.cancel != nil {
		b.cancel()
	}
	b.wg.Wait()
}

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

func (b *Bridge) Connected() bool {
	if b == nil {
		return false
	}
	return b.connected.Load()
}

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
			b.connected.Store(false)
			b.log.Warn("cloud presence post failed", "err", err)
			backoff = nextBackoff(backoff, b.cfg.ReconnectInitial, b.cfg.ReconnectMax)
			if backoff > wait {
				wait = backoff
			}
		} else {
			b.connected.Store(true)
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
	var agents []string
	if b.connectedAgentsFn != nil {
		agents = b.connectedAgentsFn()
	}
	payload := derivePresence(b.handle, b.machineID, sessions, agents)
	return b.postBearerJSON(ctx, "/v1/presence", payload)
}

func derivePresence(handle, machineID string, sessions []fold.Session, connectedAgents []string) PresencePayload {
	status := "online"
	var primary *fold.Session
	for i := range sessions {
		s := &sessions[i]
		if !presenceEligible(s) {
			continue
		}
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
		Handle:          handle,
		MachineID:       machineID,
		Status:          status,
		ConnectedAgents: connectedAgents,
	}
	if primary != nil {
		p.Repo = clipLen(strings.TrimSpace(primary.Repo), 500)
		p.Branch = clipLen(strings.TrimSpace(primary.Branch), 500)
	}
	return p
}

func presenceEligible(s *fold.Session) bool {
	switch s.Status {
	case fold.StatusRunning, fold.StatusWaiting, fold.StatusIdle:
		return true
	default:
		return false
	}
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

type rateLimitError struct {
	retryAfter time.Duration
	message    string
}

func (e *rateLimitError) Error() string { return e.message }

type unauthorizedError struct {
	message string
}

func (e *unauthorizedError) Error() string { return e.message }

func parseRetryAfter(value string, now time.Time) time.Duration {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return 0
	}
	if seconds, err := strconv.Atoi(trimmed); err == nil && seconds > 0 {
		return time.Duration(seconds) * time.Second
	}
	if at, err := http.ParseTime(trimmed); err == nil {
		if wait := at.Sub(now); wait > 0 {
			return wait
		}
	}
	return 0
}

func (b *Bridge) outboundLoop(ctx context.Context) {
	ticker := time.NewTicker(b.cfg.FlushInterval)
	defer ticker.Stop()

	pending := make([]pendingOpsEvent, 0, b.cfg.MaxBatchSize)
	defer func() { b.unsent = pending }()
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
				var limited *rateLimitError
				if errors.As(err, &limited) {
					if ctx.Err() == nil {
						b.log.Warn("cloud ops events rate limited", "count", len(unsent), "retry_after", limited.retryAfter)
					}
					rebuilt := make([]pendingOpsEvent, 0, len(unsent)+len(rest))
					rebuilt = append(rebuilt, unsent...)
					rebuilt = append(rebuilt, rest...)
					pending = rebuilt
					trimPending()
					backoff = nextBackoff(backoff, b.cfg.ReconnectInitial, b.cfg.ReconnectMax)
					wait := limited.retryAfter
					if wait <= 0 {
						wait = backoff
					}
					nextAllowed = b.now().Add(wait)
					return
				}
				var unauthorized *unauthorizedError
				isUnauthorized := errors.As(err, &unauthorized)
				if ctx.Err() == nil {
					if isUnauthorized {
						b.log.Error("cloud token rejected; run snxw login to re-authenticate", "count", len(unsent))
					} else {
						b.log.Warn("cloud ops events post failed", "count", len(unsent), "err", err)
					}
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

				backoff = nextBackoff(backoff, b.cfg.ReconnectInitial, b.cfg.ReconnectMax)
				if isUnauthorized && len(chunk) > 0 && chunk[len(chunk)-1].attempts >= 2 {
					backoff = b.cfg.ReconnectMax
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

func (b *Bridge) Shutdown(ctx context.Context) {
	if b == nil {
		return
	}
	stopped := make(chan struct{})
	go func() {
		b.Stop()
		close(stopped)
	}()
	select {
	case <-stopped:
	case <-ctx.Done():
		b.log.Warn("cloud sync did not stop in time; skipping final flush")
		return
	}
	b.finalFlush(ctx)
}

func (b *Bridge) finalFlush(ctx context.Context) {
	items := b.unsent
	b.unsent = nil
	for queued := true; queued; {
		select {
		case item := <-b.outbox:
			items = append(items, pendingOpsEvent{ev: b.toOpsEvent(item)})
		default:
			queued = false
		}
	}
	for len(items) > 0 {
		n := min(len(items), b.cfg.MaxBatchSize)
		unsent, err := b.sendPendingOpsEvents(ctx, items[:n])
		if err != nil {
			b.log.Warn("cloud sync could not deliver events before shutdown", "undelivered", len(unsent)+len(items)-n, "err", err)
			return
		}
		items = items[n:]
	}
}

func (b *Bridge) dropOrSplit(ctx context.Context, items []pendingOpsEvent, reason string) ([]pendingOpsEvent, error) {
	if len(items) == 1 {
		b.recordDropped(1, reason)
		return nil, nil
	}
	return b.sendSplitPending(ctx, items, len(items)/2)
}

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
	redacted := []byte(redact.Redact(json.RawMessage(raw)))
	if len(redacted) > maxOpsBodyBytes {
		return b.dropOrSplit(ctx, items, "oversized_event")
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
		return b.dropOrSplit(ctx, items, "oversized_event")
	}

	ts := strconv.FormatInt(b.now().Unix(), 10)
	sig := SignPayload(b.cfg.OpsSecret, ts, wireBytes)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.baseURL+"/v1/ops/events", bytes.NewReader(wireBytes))
	if err != nil {
		return bumpAttempts(items), err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Content-Encoding", "gzip")
	if token := strings.TrimSpace(b.cfg.Token); strings.HasPrefix(token, "snxd_") {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set(HeaderOpsTimestamp, ts)
	req.Header.Set(HeaderOpsSignature, "sha256="+sig)

	resp, err := b.httpClient.Do(req)
	if err != nil {
		return items, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil, nil
	}
	if resp.StatusCode == http.StatusRequestEntityTooLarge {
		return b.dropOrSplit(ctx, items, "http_413")
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		return items, &rateLimitError{
			retryAfter: parseRetryAfter(resp.Header.Get("Retry-After"), b.now()),
			message:    "POST /v1/ops/events: rate limited (429)",
		}
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return bumpAttempts(items), &unauthorizedError{
			message: "POST /v1/ops/events: unauthorized (401) — run snxw login to re-authenticate",
		}
	}
	if resp.StatusCode >= 400 && resp.StatusCode < 500 &&
		resp.StatusCode != http.StatusRequestTimeout {
		b.recordDropped(len(items), fmt.Sprintf("http_%d", resp.StatusCode))
		return nil, nil
	}
	if resp.StatusCode >= 500 {
		return items, fmt.Errorf("POST /v1/ops/events: unexpected status %s", resp.Status)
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

func (b *Bridge) postBearerJSON(ctx context.Context, path string, v any) error {
	return b.postBearerJSONStatus(ctx, path, v, false)
}

func (b *Bridge) postBearerJSONStatus(ctx context.Context, path string, v any, allowConflict bool) error {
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
	if (allowConflict && resp.StatusCode == http.StatusConflict) || (resp.StatusCode >= 200 && resp.StatusCode < 300) {
		return nil
	}
	return fmt.Errorf("POST %s: unexpected status %s", path, resp.Status)
}

func (b *Bridge) inboundLoop(ctx context.Context) {
	backoff := b.cfg.ReconnectInitial
	sseFallback := false
	for {
		if ctx.Err() != nil {
			return
		}
		var (
			resetBackoff bool
			err          error
		)
		if !sseFallback {
			var fallback bool
			resetBackoff, fallback, err = b.drainInboxWSOnce(ctx)
			if fallback {
				sseFallback = true
				resetBackoff = false
				err = nil
			} else if ctx.Err() != nil {
				return
			}
		}
		if sseFallback {
			resetBackoff, err = b.drainInboxOnce(ctx)
			sseFallback = false
			if ctx.Err() != nil {
				return
			}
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
			backoff = nextBackoff(backoff, b.cfg.ReconnectInitial, b.cfg.ReconnectMax)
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
	if err := sc.Err(); err != nil {
		return progressed, err
	}
	return true, nil
}

func (b *Bridge) handleInboxFrame(ctx context.Context, frameID, frameEvent string, data []byte) error {
	var msg InboxMessage
	if err := json.Unmarshal(data, &msg); err != nil {
		b.log.Debug("cloud inbox skip invalid json", "err", err)
		return nil
	}
	msg.ID = firstNonEmpty(msg.ID, frameID)
	msg.Type = firstNonEmpty(msg.Type, frameEvent)
	if !isActionableInboxType(msg.Type) {
		return nil
	}

	from := firstNonEmpty(msg.FromHandle, msg.From)
	to := firstNonEmpty(msg.ToHandle, msg.To)

	bodyMap := map[string]any{
		"inbox_id":     msg.ID,
		"message_type": msg.Type,
		"handle":       b.handle,
		"reason":       msg.Type,
	}
	if msg.Seq != 0 {
		bodyMap["seq"] = msg.Seq
	}
	setNonEmpty(bodyMap, "thread_id", msg.ThreadID)
	setNonEmpty(bodyMap, "card_id", msg.CardID)
	if from != "" {
		bodyMap["from"] = from
		bodyMap["from_handle"] = from
	}
	if to != "" {
		bodyMap["to"] = to
		bodyMap["to_handle"] = to
	}
	setNonEmpty(bodyMap, "command", msg.Command)
	setNonEmpty(bodyMap, "status", msg.Status)
	setNonEmpty(bodyMap, "created_at", msg.CreatedAt)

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

	session := firstNonEmpty(msg.Session, msg.ThreadID, msg.CardID, b.handle)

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
	return b.postBearerJSONStatus(ctx, "/v1/messages/"+url.PathEscape(id)+"/ack", map[string]string{"status": "claimed"}, true)
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func setNonEmpty(m map[string]any, key, val string) {
	if val != "" {
		m[key] = val
	}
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
