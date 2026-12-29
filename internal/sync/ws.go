package cloudsync

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
)

var wsPingInterval = 45 * time.Second
var wsDialTimeout = 15 * time.Second
var wsStableConnection = 30 * time.Second

func (b *Bridge) wsEndpoint(lastEventID string) string {
	base := b.baseURL
	if strings.HasPrefix(base, "https://") {
		base = "wss://" + strings.TrimPrefix(base, "https://")
	} else if strings.HasPrefix(base, "http://") {
		base = "ws://" + strings.TrimPrefix(base, "http://")
	}
	params := url.Values{}
	params.Set("handle", b.handle)
	if lastEventID != "" {
		params.Set("lastEventId", lastEventID)
	}
	return base + "/v1/inbox/ws?" + params.Encode()
}

type wsInboxFrame struct {
	Event string          `json:"event"`
	ID    json.RawMessage `json:"id"`
	Data  json.RawMessage `json:"data"`
}

func wsFrameID(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return ""
	}
	switch v := value.(type) {
	case float64:
		if v >= 0 && v == math.Trunc(v) {
			return strconv.FormatInt(int64(v), 10)
		}
	case string:
		if isNonNegativeInt(v) {
			return v
		}
	}
	return ""
}

func (b *Bridge) drainInboxWSOnce(ctx context.Context) (bool, bool, error) {
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+b.cfg.Token)
	dialCtx, cancelDial := context.WithTimeout(ctx, wsDialTimeout)
	conn, resp, err := websocket.Dial(dialCtx, b.wsEndpoint(b.LastEventID()), &websocket.DialOptions{
		HTTPClient: b.streamClient,
		HTTPHeader: headers,
	})
	cancelDial()
	if err != nil {
		if resp != nil && (resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed) {
			return false, true, nil
		}
		return false, false, err
	}
	defer conn.CloseNow()
	conn.SetReadLimit(4 << 20)
	connectedAt := b.now()
	stable := func(progressed bool) bool {
		return progressed || b.now().Sub(connectedAt) >= wsStableConnection
	}

	sessionCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	pingDone := make(chan struct{})
	go func() {
		defer close(pingDone)
		ticker := time.NewTicker(wsPingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-sessionCtx.Done():
				return
			case <-ticker.C:
				if err := conn.Write(sessionCtx, websocket.MessageText, []byte("ping")); err != nil {
					cancel()
					return
				}
			}
		}
	}()
	defer func() {
		cancel()
		<-pingDone
	}()

	progressed := false
	for {
		readTimeout := wsPingInterval + 30*time.Second
		readCtx, cancelRead := context.WithTimeout(sessionCtx, readTimeout)
		typ, data, err := conn.Read(readCtx)
		cancelRead()
		if err != nil {
			if ctx.Err() != nil {
				return progressed, false, ctx.Err()
			}
			return stable(progressed), false, err
		}
		if typ != websocket.MessageText && typ != websocket.MessageBinary {
			continue
		}
		text := strings.TrimSpace(string(data))
		if text == "" || text == "pong" {
			continue
		}
		var frame wsInboxFrame
		if err := json.Unmarshal(data, &frame); err != nil {
			continue
		}
		if frame.Event == "" || frame.Event == "ready" || len(frame.Data) == 0 {
			continue
		}
		id := wsFrameID(frame.ID)
		if err := b.handleInboxFrame(sessionCtx, id, frame.Event, frame.Data); err != nil {
			return stable(progressed), false, err
		}
		if id != "" {
			b.setLastEventID(id)
			progressed = true
		}
	}
}
