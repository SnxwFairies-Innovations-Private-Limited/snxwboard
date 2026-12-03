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

	after := mergeTOMLSection(before, block)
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

// mergeTOMLSection replaces or removes [mcp_servers.snxwboard] (and any
// [mcp_servers.snxwboard.*] sub-tables) while preserving all other TOML lines,
// comments, and whitespace verbatim.
func mergeTOMLSection(before []byte, block *string) []byte {
	src := string(before)
	if len(bytes.TrimSpace(before)) == 0 {
		if block == nil {
			return before
		}
		return []byte(*block)
	}

	lines := strings.Split(src, "\n")
	hadTrailingNL := strings.HasSuffix(src, "\n")
	if hadTrailingNL {
		lines = lines[:len(lines)-1]
	}

	var (
		out      []string
		skipping bool
		replaced bool
		foundAny bool
	)

	blockLines := []string(nil)
	if block != nil {
		blockLines = strings.Split(strings.TrimSuffix(*block, "\n"), "\n")
	}

	for _, line := range lines {
		if name, ok := tomlTableHeader(line); ok {
			if isCodexSnxwSection(name) {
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
		}
		if skipping {
			continue
		}
		out = append(out, line)
	}

	if !foundAny {
		if block == nil {
			return before
		}
		for len(out) > 0 && strings.TrimSpace(out[len(out)-1]) == "" {
			out = out[:len(out)-1]
		}
		if len(out) > 0 {
			out = append(out, "")
		}
		out = append(out, blockLines...)
	}

	if block == nil {
		for len(out) > 0 && strings.TrimSpace(out[len(out)-1]) == "" {
			out = out[:len(out)-1]
		}
		if len(out) == 0 {
			return []byte{}
		}
	}

	res := strings.Join(out, "\n") + "\n"
	return []byte(res)
}

// tomlTableHeader extracts the table name from a TOML [table] or [[array]]
// header line, ignoring trailing comments. Returns ("", false) for non-headers.
func tomlTableHeader(line string) (string, bool) {
	s := strings.TrimSpace(line)
	if !strings.HasPrefix(s, "[") {
		return "", false
	}
	double := strings.HasPrefix(s, "[[")
	closeDelim := "]"
	startIdx := 1
	if double {
		closeDelim = "]]"
		startIdx = 2
	}
	endIdx := strings.Index(s[startIdx:], closeDelim)
	if endIdx < 0 {
		return "", false
	}
	rest := strings.TrimSpace(s[startIdx+endIdx+len(closeDelim):])
	if rest != "" && !strings.HasPrefix(rest, "#") {
		return "", false
	}
	name := strings.TrimSpace(s[startIdx : startIdx+endIdx])
	if name == "" {
		return "", false
	}
	return name, true
}

func isCodexSnxwSection(name string) bool {
	return name == codexSectionName || strings.HasPrefix(name, codexSectionName+".")
}
