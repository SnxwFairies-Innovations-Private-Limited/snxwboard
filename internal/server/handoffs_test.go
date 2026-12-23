package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/snxwfairies/snxwboard/internal/store"
)

func handoffReq(method, path, token, body string) *http.Request {
	req := httptest.NewRequest(method, "http://127.0.0.1"+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	return req
}

func TestHandoffsHTTPRedactionMirrorAndPullContext(t *testing.T) {
	s, st := newTestServer(t, 0)
	h := s.Handler()
	repoDir := t.TempDir()

	if err := st.InsertBatch(context.Background(), []store.Event{
		{TS: 1000, Source: "claude", Session: "sess-42", Kind: "tool.start", Body: json.RawMessage(`{"tool":"Edit","file":"main.go"}`)},
		{TS: 1001, Source: "claude", Session: "sess-42", Kind: "tool.end", Body: json.RawMessage(`{"tool":"Edit","ok":true}`)},
	}); err != nil {
		t.Fatalf("seed events: %v", err)
	}

	unauth := httptest.NewRecorder()
	h.ServeHTTP(unauth, handoffReq(http.MethodGet, "/v1/handoffs", "", ""))
	if unauth.Code != http.StatusUnauthorized {
		t.Fatalf("unauth status = %d, want 401", unauth.Code)
	}

	traverseBody := `{"repo":"snxwboard","title":"bad mirror","mirror_dir":"` + filepath.Join(repoDir, "..", "escape") + `"}`
	travRec := httptest.NewRecorder()
	h.ServeHTTP(travRec, handoffReq(http.MethodPost, "/v1/handoffs", testToken, traverseBody))
	if travRec.Code != http.StatusBadRequest {
		t.Fatalf("traversal status = %d, want 400 (body=%s)", travRec.Code, travRec.Body.String())
	}

	createPayload := map[string]any{
		"repo":         "snxwboard",
		"branch":       "feat/launch",
		"title":        "Ship v0.1.0",
		"from_agent":   "claude",
		"from_session": "sess-42",
		"to_agent":     "cursor",
		"git_head":     "deadbeef",
		"summary":      "Used token AKIAIOSFODNN7EXAMPLE during debug",
		"remaining":    "Run release check",
		"rejected":     "Skip checksums",
		"verification": "go test ./...",
		"files":        []string{"cmd/snxw/main.go"},
		"mirror_dir":   repoDir,
	}
	rawCreate, _ := json.Marshal(createPayload)
	createRec := httptest.NewRecorder()
	h.ServeHTTP(createRec, handoffReq(http.MethodPost, "/v1/handoffs", testToken, string(rawCreate)))
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create status = %d, want 201 (body=%s)", createRec.Code, createRec.Body.String())
	}

	var createdResp struct {
		Handoff store.Handoff `json:"handoff"`
	}
	if err := json.Unmarshal(createRec.Body.Bytes(), &createdResp); err != nil {
		t.Fatalf("decode create: %v", err)
	}
	hoff := createdResp.Handoff
	if strings.Contains(hoff.Summary, "AKIAIOSFODNN7EXAMPLE") || !strings.Contains(hoff.Summary, "[redacted]") {
		t.Fatalf("summary was not redacted: %q", hoff.Summary)
	}
	if hoff.MarkdownPath == "" {
		t.Fatal("expected markdown_path to be set")
	}
	mdBytes, err := os.ReadFile(hoff.MarkdownPath)
	if err != nil {
		t.Fatalf("read mirror: %v", err)
	}
	if strings.Contains(string(mdBytes), "AKIAIOSFODNN7EXAMPLE") || !strings.Contains(string(mdBytes), hoff.ID) {
		t.Fatalf("mirror content invalid: %s", string(mdBytes))
	}

	getRec := httptest.NewRecorder()
	h.ServeHTTP(getRec, handoffReq(http.MethodGet, "/v1/handoffs/"+hoff.ID, testToken, ""))
	if getRec.Code != http.StatusOK {
		t.Fatalf("get status = %d, want 200", getRec.Code)
	}
	var getResp struct {
		Handoff       store.Handoff `json:"handoff"`
		SessionEvents []store.Event `json:"session_events"`
	}
	if err := json.Unmarshal(getRec.Body.Bytes(), &getResp); err != nil {
		t.Fatalf("decode get: %v", err)
	}
	if len(getResp.SessionEvents) != 2 || getResp.SessionEvents[0].Kind != "tool.start" {
		t.Fatalf("expected 2 chronological session events, got %+v", getResp.SessionEvents)
	}

	pickRec := httptest.NewRecorder()
	h.ServeHTTP(pickRec, handoffReq(http.MethodPost, "/v1/handoffs/"+hoff.ID+"/pickup", testToken, `{"agent":"cursor","version":1,"ttl_seconds":300}`))
	if pickRec.Code != http.StatusOK {
		t.Fatalf("pickup status = %d, want 200 (body=%s)", pickRec.Code, pickRec.Body.String())
	}

	conflictRec := httptest.NewRecorder()
	h.ServeHTTP(conflictRec, handoffReq(http.MethodPost, "/v1/handoffs/"+hoff.ID+"/pickup", testToken, `{"agent":"codex","ttl_seconds":300}`))
	if conflictRec.Code != http.StatusConflict {
		t.Fatalf("conflict pickup status = %d, want 409", conflictRec.Code)
	}

	doneRec := httptest.NewRecorder()
	h.ServeHTTP(doneRec, handoffReq(http.MethodPost, "/v1/handoffs/"+hoff.ID+"/complete", testToken, `{"agent":"cursor","summary":"Done","verification":"ok"}`))
	if doneRec.Code != http.StatusOK {
		t.Fatalf("complete status = %d, want 200 (body=%s)", doneRec.Code, doneRec.Body.String())
	}
	mdBytes, err = os.ReadFile(hoff.MarkdownPath)
	if err != nil || !strings.Contains(string(mdBytes), "status: done") {
		t.Fatalf("mirror was not refreshed on completion (err=%v): %s", err, mdBytes)
	}
}

func TestHandoffMirrorFailureKeepsHandoffAndNamesIt(t *testing.T) {
	s, st := newTestServer(t, 0)
	repoDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(repoDir, ".snxw"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{"repo": "snxwboard", "title": "t", "mirror_dir": repoDir})
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, handoffReq(http.MethodPost, "/v1/handoffs", testToken, string(body)))
	items, err := st.ListHandoffs(context.Background(), "", "", 10)
	if err != nil || len(items) != 1 {
		t.Fatalf("handoffs = %v, err = %v, want one saved handoff", items, err)
	}
	if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), items[0].ID) {
		t.Fatalf("status = %d body = %s, want 500 naming %s", rec.Code, rec.Body.String(), items[0].ID)
	}
}

func TestHandoffMirrorMetadataStaysOnOneLine(t *testing.T) {
	s, _ := newTestServer(t, 0)
	h, err := s.createHandoff(context.Background(), createHandoffBody{
		Repo: "snxwboard", Title: "Fix\nit", Branch: "main\nstatus: done", MirrorDir: t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	md, err := os.ReadFile(h.MarkdownPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(md), "\nstatus: done") || !strings.Contains(string(md), "# Fix it\n") {
		t.Fatalf("metadata broke out of its line: %s", md)
	}
}
