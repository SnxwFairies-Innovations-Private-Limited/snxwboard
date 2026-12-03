package mcpboard

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
)

const (
	maxStreamableBodyBytes = 4 << 20
	maxStreamableBatchSize = 100
)

// ServeHTTP serves the Model Context Protocol over Streamable HTTP (POST /mcp).
// It shares the exact same JSON-RPC dispatch and tool handlers as Serve (stdio).
//
// Single JSON-RPC requests return 200 OK with application/json; notifications
// return 202 Accepted with an empty body. Batch arrays are handled element by
// element, returning 202 Accepted when every item is a notification.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxStreamableBodyBytes)
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeRPCJSON(w, http.StatusRequestEntityTooLarge, errorResponse(nil, codeInvalid, "request body too large"))
			return
		}
		writeRPCJSON(w, http.StatusBadRequest, errorResponse(nil, codeInvalid, "read body: "+err.Error()))
		return
	}

	data := bytes.TrimSpace(raw)
	if len(data) == 0 {
		writeRPCJSON(w, http.StatusBadRequest, errorResponse(nil, codeInvalid, "empty body"))
		return
	}

	if data[0] == '[' {
		s.serveBatchHTTP(w, r, data)
		return
	}

	var req request
	if err := json.Unmarshal(data, &req); err != nil {
		writeRPCJSON(w, http.StatusBadRequest, errorResponse(nil, codeParse, "invalid JSON: "+err.Error()))
		return
	}

	resp, send := s.handle(r.Context(), req)
	if !send {
		w.Header().Set("MCP-Protocol-Version", ProtocolVersion)
		w.WriteHeader(http.StatusAccepted)
		return
	}
	writeRPCJSON(w, http.StatusOK, resp)
}

func (s *Server) serveBatchHTTP(w http.ResponseWriter, r *http.Request, data []byte) {
	var rawItems []json.RawMessage
	if err := json.Unmarshal(data, &rawItems); err != nil {
		writeRPCJSON(w, http.StatusBadRequest, errorResponse(nil, codeParse, "invalid JSON: "+err.Error()))
		return
	}
	if len(rawItems) == 0 {
		writeRPCJSON(w, http.StatusBadRequest, errorResponse(nil, codeInvalid, "empty batch"))
		return
	}
	if len(rawItems) > maxStreamableBatchSize {
		writeRPCJSON(w, http.StatusBadRequest, errorResponse(nil, codeInvalid, "batch too large"))
		return
	}

	out := make([]response, 0, len(rawItems))
	for _, item := range rawItems {
		var req request
		if err := json.Unmarshal(item, &req); err != nil {
			out = append(out, errorResponse(nil, codeParse, "invalid JSON: "+err.Error()))
			continue
		}
		resp, send := s.handle(r.Context(), req)
		if send {
			out = append(out, resp)
		}
	}
	if len(out) == 0 {
		w.Header().Set("MCP-Protocol-Version", ProtocolVersion)
		w.WriteHeader(http.StatusAccepted)
		return
	}
	writeRPCJSON(w, http.StatusOK, out)
}

func writeRPCJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("MCP-Protocol-Version", ProtocolVersion)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
