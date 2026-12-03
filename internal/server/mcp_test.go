package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/snxwfairies/snxwboard/internal/mcpboard"
)

func postMCPRequest(h http.Handler, token, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mcp", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestMCPEndpointAuthAndTools(t *testing.T) {
	s, st := newTestServer(t, 0)
	h := s.Handler()

	// Unauthenticated and wrong-token requests must be rejected with 401.
	if rec := postMCPRequest(h, "", `{"jsonrpc":"2.0","id":1,"method":"ping"}`); rec.Code != http.StatusUnauthorized {
		t.Fatalf("no token status = %d, want 401", rec.Code)
	}
	if rec := postMCPRequest(h, "wrong", `{"jsonrpc":"2.0","id":1,"method":"ping"}`); rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong token status = %d, want 401", rec.Code)
	}

	// Notification returns 202 with protocol version header.
	notifRec := postMCPRequest(h, testToken, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)
	if notifRec.Code != http.StatusAccepted {
		t.Fatalf("notification status = %d, want 202", notifRec.Code)
	}
	if got := notifRec.Header().Get("MCP-Protocol-Version"); got != mcpboard.ProtocolVersion {
		t.Fatalf("MCP-Protocol-Version = %q, want %q", got, mcpboard.ProtocolVersion)
	}

	// Valid token: snxw_ingest persists and folds into SQLite.
	ingPayload := `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"snxw_ingest","arguments":{"kind":"session.start","session":"mcp-s1","body":{"repo":"snxwboard","title":"build"}}}}`
	rec := postMCPRequest(h, testToken, ingPayload)
	if rec.Code != http.StatusOK {
		t.Fatalf("snxw_ingest status = %d, want 200 (body %s)", rec.Code, rec.Body)
	}
	if got := rec.Header().Get("MCP-Protocol-Version"); got != mcpboard.ProtocolVersion {
		t.Fatalf("MCP-Protocol-Version = %q, want %q", got, mcpboard.ProtocolVersion)
	}
	waitForEvents(t, st, 1)

	// list_sessions sees the folded session via the shared Backend.
	listPayload := `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_sessions","arguments":{}}}`
	listRec := postMCPRequest(h, testToken, listPayload)
	if listRec.Code != http.StatusOK {
		t.Fatalf("list_sessions status = %d, want 200", listRec.Code)
	}
	var rpcResp struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &rpcResp); err != nil {
		t.Fatalf("decode rpc response: %v", err)
	}
	if len(rpcResp.Result.Content) == 0 || !strings.Contains(rpcResp.Result.Content[0].Text, `"mcp-s1"`) {
		t.Fatalf("list_sessions output missing mcp-s1: %s", listRec.Body.String())
	}

	// Batch request over POST /mcp.
	batchRec := postMCPRequest(h, testToken, `[{"jsonrpc":"2.0","id":4,"method":"ping"},{"jsonrpc":"2.0","id":5,"method":"tools/list"}]`)
	if batchRec.Code != http.StatusOK {
		t.Fatalf("batch status = %d, want 200 (body %s)", batchRec.Code, batchRec.Body)
	}
	var batch []map[string]any
	if err := json.Unmarshal(batchRec.Body.Bytes(), &batch); err != nil {
		t.Fatalf("decode batch: %v", err)
	}
	if len(batch) != 2 {
		t.Fatalf("batch length = %d, want 2", len(batch))
	}
}

func TestMCPEndpointMethodNotAllowed(t *testing.T) {
	s, _ := newTestServer(t, 0)
	h := s.Handler()

	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodPut, http.MethodDelete} {
		t.Run(method, func(t *testing.T) {
			req := httptest.NewRequest(method, "http://127.0.0.1/mcp", nil)
			req.Header.Set("Authorization", "Bearer "+testToken)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			if rec.Code != http.StatusMethodNotAllowed {
				t.Fatalf("%s /mcp status = %d, want 405 (body=%q)", method, rec.Code, rec.Body.String())
			}
			if got := rec.Header().Get("Allow"); got != http.MethodPost {
				t.Fatalf("%s /mcp Allow header = %q, want %q", method, got, http.MethodPost)
			}
			// Must not fall through to the web UI HTML.
			if strings.Contains(strings.ToLower(rec.Body.String()), "<html") {
				t.Fatalf("%s /mcp unexpectedly returned HTML web UI", method)
			}
		})
	}
}
