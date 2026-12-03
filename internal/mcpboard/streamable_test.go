package mcpboard

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func postMCP(t *testing.T, url, body string) *http.Response {
	t.Helper()
	resp, err := http.Post(url, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatalf("POST %s: %v", url, err)
	}
	return resp
}

func decodeBodyMap(t *testing.T, r io.Reader) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.NewDecoder(r).Decode(&m); err != nil {
		t.Fatalf("decode json: %v", err)
	}
	return m
}

func TestStreamableHTTPInitializeAndTools(t *testing.T) {
	b, _ := seeded()
	b.events = []Event{
		{Seq: 1, Kind: "tool.start", Session: "calm", Body: json.RawMessage(`{"tool":"Bash","command":"go test"}`)},
	}
	ts := httptest.NewServer(New(b))
	defer ts.Close()

	// initialize
	resp := postMCP(t, ts.URL, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("initialize status = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("MCP-Protocol-Version"); got != ProtocolVersion {
		t.Errorf("MCP-Protocol-Version = %q, want %q", got, ProtocolVersion)
	}
	initBody := decodeBodyMap(t, resp.Body)
	result := initBody["result"].(map[string]any)
	if result["protocolVersion"] != ProtocolVersion {
		t.Errorf("protocolVersion = %v", result["protocolVersion"])
	}

	// notification returns 202 Accepted with empty body and protocol header
	nResp := postMCP(t, ts.URL, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)
	defer nResp.Body.Close()
	if nResp.StatusCode != http.StatusAccepted {
		t.Fatalf("notification status = %d, want 202", nResp.StatusCode)
	}
	if got := nResp.Header.Get("MCP-Protocol-Version"); got != ProtocolVersion {
		t.Errorf("notification MCP-Protocol-Version = %q, want %q", got, ProtocolVersion)
	}
	if raw, _ := io.ReadAll(nResp.Body); len(bytes.TrimSpace(raw)) != 0 {
		t.Fatalf("notification body = %q, want empty", raw)
	}

	// tools/list returns all 6 tools
	lResp := postMCP(t, ts.URL, `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)
	defer lResp.Body.Close()
	if lResp.StatusCode != http.StatusOK {
		t.Fatalf("tools/list status = %d, want 200", lResp.StatusCode)
	}
	listBody := decodeBodyMap(t, lResp.Body)
	toolsList := listBody["result"].(map[string]any)["tools"].([]any)
	if len(toolsList) != 6 {
		t.Fatalf("tools count = %d, want 6", len(toolsList))
	}

	// tools/call whats_running
	wResp := postMCP(t, ts.URL, call("3", "whats_running", `{}`))
	defer wResp.Body.Close()
	got := toolJSON(t, decodeBodyMap(t, wResp.Body))
	if got["total"].(float64) != 4 {
		t.Errorf("whats_running total = %v, want 4", got["total"])
	}

	// tools/call search_feed
	sResp := postMCP(t, ts.URL, call("4", "search_feed", `{"query":"go test"}`))
	defer sResp.Body.Close()
	found := toolJSON(t, decodeBodyMap(t, sResp.Body))
	if found["count"].(float64) != 1 {
		t.Errorf("search_feed count = %v, want 1", found["count"])
	}

	// tools/call snxw_ingest
	iResp := postMCP(t, ts.URL, call("5", "snxw_ingest", `{"kind":"tool.start","session":"calm","body":{"tool":"Read"}}`))
	defer iResp.Body.Close()
	ing := toolJSON(t, decodeBodyMap(t, iResp.Body))
	if ing["accepted"] != true {
		t.Errorf("snxw_ingest accepted = %v", ing["accepted"])
	}
	if len(b.ingested) != 1 || b.ingested[0].Kind != "tool.start" {
		t.Errorf("ingested = %+v", b.ingested)
	}
}

func TestStreamableHTTPBatchAndErrors(t *testing.T) {
	b, _ := seeded()
	ts := httptest.NewServer(New(b))
	defer ts.Close()

	// Non-POST rejected with 405
	gResp, err := http.Get(ts.URL)
	if err != nil {
		t.Fatal(err)
	}
	gResp.Body.Close()
	if gResp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("GET status = %d, want 405", gResp.StatusCode)
	}
	if allow := gResp.Header.Get("Allow"); allow != http.MethodPost {
		t.Fatalf("Allow = %q, want POST", allow)
	}

	// Empty body returns 400
	emptyResp := postMCP(t, ts.URL, "   ")
	defer emptyResp.Body.Close()
	if emptyResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty body status = %d, want 400", emptyResp.StatusCode)
	}

	// Empty batch returns 400
	emptyBatchResp := postMCP(t, ts.URL, `[]`)
	defer emptyBatchResp.Body.Close()
	if emptyBatchResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty batch status = %d, want 400", emptyBatchResp.StatusCode)
	}

	// Invalid JSON returns 400 with JSON-RPC parse error
	badResp := postMCP(t, ts.URL, `{not json`)
	defer badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad json status = %d, want 400", badResp.StatusCode)
	}
	badMap := decodeBodyMap(t, badResp.Body)
	if badMap["error"].(map[string]any)["code"].(float64) != codeParse {
		t.Errorf("error code = %v, want %d", badMap["error"], codeParse)
	}

	// Batch with 1 request + 1 notification returns array of length 1
	batchPayload := `[{"jsonrpc":"2.0","id":10,"method":"ping"},{"jsonrpc":"2.0","method":"notifications/initialized"}]`
	bResp := postMCP(t, ts.URL, batchPayload)
	defer bResp.Body.Close()
	if bResp.StatusCode != http.StatusOK {
		t.Fatalf("batch status = %d, want 200", bResp.StatusCode)
	}
	if got := bResp.Header.Get("MCP-Protocol-Version"); got != ProtocolVersion {
		t.Errorf("batch MCP-Protocol-Version = %q, want %q", got, ProtocolVersion)
	}
	var batchOut []map[string]any
	if err := json.NewDecoder(bResp.Body).Decode(&batchOut); err != nil {
		t.Fatalf("decode batch: %v", err)
	}
	if len(batchOut) != 1 || batchOut[0]["id"].(float64) != 10 {
		t.Fatalf("batchOut = %v, want 1 response for id 10", batchOut)
	}

	// Batch containing only notifications returns 202 Accepted with empty body
	notifBatch := postMCP(t, ts.URL, `[{"jsonrpc":"2.0","method":"notifications/initialized"}]`)
	defer notifBatch.Body.Close()
	if notifBatch.StatusCode != http.StatusAccepted {
		t.Fatalf("notifications-only batch status = %d, want 202", notifBatch.StatusCode)
	}
	if got := notifBatch.Header.Get("MCP-Protocol-Version"); got != ProtocolVersion {
		t.Errorf("notifications-only batch MCP-Protocol-Version = %q, want %q", got, ProtocolVersion)
	}
	if raw, _ := io.ReadAll(notifBatch.Body); len(bytes.TrimSpace(raw)) != 0 {
		t.Fatalf("notifications-only batch body = %q, want empty", raw)
	}
}
