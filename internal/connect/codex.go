package connect

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	codexSectionName = "mcp_servers.snxwboard"
	mcpEndpointPath  = "/mcp"
)

// CodexConfigPath returns <configDir>/config.toml when configDir is set,
// $CODEX_HOME/config.toml when CODEX_HOME is set, or ~/.codex/config.toml.
func CodexConfigPath(configDir string) (string, error) {
	if configDir == "" {
		configDir = os.Getenv("CODEX_HOME")
	}
	if configDir != "" {
		return filepath.Join(configDir, "config.toml"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("home dir: %w", err)
	}
	return filepath.Join(home, ".codex", "config.toml"), nil
}

// ConnectCodex merges [mcp_servers.snxwboard] pointing to the local daemon's
// Streamable HTTP POST /mcp endpoint with its bearer token into the Codex
// config.toml at path, preserving all other TOML sections and comments.
// It returns true when the file changed.
func ConnectCodex(path, addr, token string) (bool, error) {
	block := renderCodexSection(addr, token)
	return editCodex(path, &block)
}

// DisconnectCodex removes [mcp_servers.snxwboard] (and any sub-tables under
// it) from the Codex config.toml at path without touching other sections.
func DisconnectCodex(path string) (bool, error) {
	return editCodex(path, nil)
}

func renderCodexSection(addr, token string) string {
	url := "http://" + addr + mcpEndpointPath
	auth := "Bearer " + token
	return fmt.Sprintf("[%s]\nurl = %s\nhttp_headers = { Authorization = %s }\n",
		codexSectionName, strconv.Quote(url), strconv.Quote(auth))
}

func editCodex(path string, block *string) (bool, error) {
	if real, err := filepath.EvalSymlinks(path); err == nil {
		path = real
	}
	before, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, fmt.Errorf("read %s: %w", path, err)
	}
	if errors.Is(err, os.ErrNotExist) && block == nil {
		return false, nil
	}

	after, err := mergeTOMLSection(before, block)
	if err != nil {
		return false, err
	}
	if bytes.Equal(before, after) {
		return false, nil
	}

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return false, fmt.Errorf("create %s: %w", filepath.Dir(path), err)
	}
	if _, err := os.Stat(path + ".snxw.bak"); len(before) > 0 && errors.Is(err, os.ErrNotExist) {
		if err := os.WriteFile(path+".snxw.bak", before, 0o600); err != nil {
			return false, fmt.Errorf("write backup: %w", err)
		}
	}
	tmp := path + ".snxw.tmp"
	if err := os.WriteFile(tmp, after, 0o600); err != nil {
		return false, fmt.Errorf("write %s: %w", tmp, err)
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return false, fmt.Errorf("replace %s: %w", path, err)
	}
	return true, nil
}

// mergeTOMLSection replaces or removes [mcp_servers.snxwboard] (including
// [mcp_servers.snxwboard.*] sub-tables, dotted keys, and single-line inline
// tables targeting mcp_servers.snxwboard) while preserving all other TOML
// lines, comments, and whitespace verbatim. If mcp_servers itself is defined
// as an inline table or a snxwboard entry spans multiple lines in an inline
// construct, mergeTOMLSection refuses cleanly with an error instead of writing
// a duplicate or corrupt TOML.
func mergeTOMLSection(before []byte, block *string) ([]byte, error) {
	src := string(before)
	if len(bytes.TrimSpace(before)) == 0 {
		if block == nil {
			return before, nil
		}
		return []byte(*block), nil
	}

	lines := strings.Split(src, "\n")
	hadTrailingNL := strings.HasSuffix(src, "\n")
	if hadTrailingNL {
		lines = lines[:len(lines)-1]
	}

	var (
		out      []string
		curTable []string
		skipping bool
		replaced bool
		foundAny bool
	)

	blockLines := []string(nil)
	if block != nil {
		blockLines = strings.Split(strings.TrimSuffix(*block, "\n"), "\n")
	}

	for _, line := range lines {
		if hdr, ok := parseTOMLTableHeader(line); ok {
			curTable = hdr
			if isCodexSnxwPath(hdr) {
				foundAny = true
				skipping = true
				if block != nil && !replaced {
					if len(out) > 0 && strings.TrimSpace(out[len(out)-1]) != "" {
						out = append(out, "")
					}
					out = append(out, blockLines...)
					replaced = true
				}
				continue
			}
			if skipping {
				skipping = false
				if replaced && len(out) > 0 && strings.TrimSpace(out[len(out)-1]) != "" {
					out = append(out, "")
				}
				if block == nil {
					for len(out) > 1 && strings.TrimSpace(out[len(out)-1]) == "" && strings.TrimSpace(out[len(out)-2]) == "" {
						out = out[:len(out)-1]
					}
				}
			}
			out = append(out, line)
			continue
		}
		if skipping {
			continue
		}

		if keys, rhs, ok := parseTOMLKeyValue(line); ok {
			fullPath := make([]string, 0, len(curTable)+len(keys))
			fullPath = append(fullPath, curTable...)
			fullPath = append(fullPath, keys...)

			if len(fullPath) == 1 && fullPath[0] == "mcp_servers" {
				if block != nil || strings.Contains(rhs, "snxwboard") {
					return nil, errors.New("cannot update snxwboard in config.toml: mcp_servers is defined as an inline table; convert it to a [mcp_servers] table first")
				}
			} else if isCodexSnxwPath(fullPath) {
				if !isSingleLineTOMLValue(rhs) {
					return nil, errors.New("cannot update snxwboard in config.toml: existing snxwboard entry spans multiple lines; remove it manually first")
				}
				foundAny = true
				// Remove the dotted/inline key without emitting a [table]
				// header mid-section, so sibling keys in curTable stay intact.
				continue
			}
		}

		out = append(out, line)
	}

	if block != nil && !replaced {
		for len(out) > 0 && strings.TrimSpace(out[len(out)-1]) == "" {
			out = out[:len(out)-1]
		}
		if len(out) > 0 {
			out = append(out, "")
		}
		out = append(out, blockLines...)
	}

	if block == nil {
		if !foundAny {
			return before, nil
		}
		for len(out) > 0 && strings.TrimSpace(out[len(out)-1]) == "" {
			out = out[:len(out)-1]
		}
		if len(out) == 0 {
			return []byte{}, nil
		}
	}

	res := strings.Join(out, "\n") + "\n"
	return []byte(res), nil
}

// parseTOMLTableHeader parses a TOML [table] or [[array]] header line,
// ignoring trailing comments and respecting quoted key segments.
func parseTOMLTableHeader(line string) ([]string, bool) {
	s := strings.TrimSpace(line)
	if !strings.HasPrefix(s, "[") {
		return nil, false
	}
	double := strings.HasPrefix(s, "[[")
	startIdx := 1
	if double {
		startIdx = 2
	}
	inDouble, inSingle, escaped := false, false, false
	closeIdx := -1
	for i := startIdx; i < len(s); i++ {
		c := s[i]
		if escaped {
			escaped = false
			continue
		}
		if inDouble {
			if c == '\\' {
				escaped = true
			} else if c == '"' {
				inDouble = false
			}
			continue
		}
		if inSingle {
			if c == '\'' {
				inSingle = false
			}
			continue
		}
		switch c {
		case '"':
			inDouble = true
		case '\'':
			inSingle = true
		case ']':
			if double {
				if i+1 < len(s) && s[i+1] == ']' {
					closeIdx = i
				}
			} else {
				closeIdx = i
			}
		}
		if closeIdx >= 0 {
			break
		}
	}
	if closeIdx < 0 {
		return nil, false
	}
	afterClose := closeIdx + 1
	if double {
		afterClose++
	}
	rest := strings.TrimSpace(s[afterClose:])
	if rest != "" && !strings.HasPrefix(rest, "#") {
		return nil, false
	}
	return parseTOMLKeyPath(s[startIdx:closeIdx])
}

// parseTOMLKeyValue extracts the dotted key path and raw value from a TOML
// assignment line (`key = value`). Returns ok=false for comments, blanks, or
// non-assignment lines.
func parseTOMLKeyValue(line string) ([]string, string, bool) {
	s := strings.TrimSpace(line)
	if s == "" || strings.HasPrefix(s, "#") || strings.HasPrefix(s, "[") {
		return nil, "", false
	}
	inDouble, inSingle, escaped := false, false, false
	eqIdx := -1
	for i := 0; i < len(s); i++ {
		c := s[i]
		if escaped {
			escaped = false
			continue
		}
		if inDouble {
			if c == '\\' {
				escaped = true
			} else if c == '"' {
				inDouble = false
			}
			continue
		}
		if inSingle {
			if c == '\'' {
				inSingle = false
			}
			continue
		}
		switch c {
		case '"':
			inDouble = true
		case '\'':
			inSingle = true
		case '#':
			return nil, "", false
		case '=':
			eqIdx = i
		}
		if eqIdx >= 0 {
			break
		}
	}
	if eqIdx <= 0 {
		return nil, "", false
	}
	keys, ok := parseTOMLKeyPath(s[:eqIdx])
	if !ok {
		return nil, "", false
	}
	return keys, strings.TrimSpace(s[eqIdx+1:]), true
}

// parseTOMLKeyPath splits a TOML key or dotted key path into unquoted segments.
func parseTOMLKeyPath(raw string) ([]string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, false
	}
	var segs []string
	i := 0
	for i < len(s) {
		for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i >= len(s) {
			return nil, false
		}
		switch s[i] {
		case '"':
			i++
			var sb strings.Builder
			closed := false
			for i < len(s) {
				c := s[i]
				i++
				if c == '\\' && i < len(s) {
					sb.WriteByte(s[i])
					i++
					continue
				}
				if c == '"' {
					closed = true
					break
				}
				sb.WriteByte(c)
			}
			if !closed {
				return nil, false
			}
			segs = append(segs, sb.String())
		case '\'':
			i++
			start := i
			for i < len(s) && s[i] != '\'' {
				i++
			}
			if i >= len(s) {
				return nil, false
			}
			segs = append(segs, s[start:i])
			i++
		default:
			start := i
			for i < len(s) && isTOMLBareKeyChar(s[i]) {
				i++
			}
			if i == start {
				return nil, false
			}
			segs = append(segs, s[start:i])
		}
		for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i == len(s) {
			break
		}
		if s[i] != '.' {
			return nil, false
		}
		i++
		if i >= len(s) {
			return nil, false
		}
	}
	return segs, len(segs) > 0
}

func isTOMLBareKeyChar(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
}

// isSingleLineTOMLValue reports whether rhs is a complete, balanced value on a
// single line (no unclosed quotes, braces, brackets, or multi-line string
// delimiters).
func isSingleLineTOMLValue(rhs string) bool {
	if rhs == "" {
		return false
	}
	if strings.HasPrefix(rhs, `"""`) || strings.HasPrefix(rhs, `'''`) {
		delim := rhs[:3]
		return strings.Contains(rhs[3:], delim)
	}
	inDouble, inSingle, escaped := false, false, false
	braces, brackets := 0, 0
	for i := 0; i < len(rhs); i++ {
		c := rhs[i]
		if escaped {
			escaped = false
			continue
		}
		if inDouble {
			if c == '\\' {
				escaped = true
			} else if c == '"' {
				inDouble = false
			}
			continue
		}
		if inSingle {
			if c == '\'' {
				inSingle = false
			}
			continue
		}
		switch c {
		case '#':
			return braces == 0 && brackets == 0
		case '"':
			inDouble = true
		case '\'':
			inSingle = true
		case '{':
			braces++
		case '}':
			braces--
			if braces < 0 {
				return false
			}
		case '[':
			brackets++
		case ']':
			brackets--
			if brackets < 0 {
				return false
			}
		}
	}
	return !inDouble && !inSingle && braces == 0 && brackets == 0
}

func isCodexSnxwPath(path []string) bool {
	return len(path) >= 2 && path[0] == "mcp_servers" && path[1] == "snxwboard"
}
