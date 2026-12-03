package connect

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
)

const openCodeServerKey = "snxwboard"

// OpenCodeConfigPath returns <configDir>/opencode.json when configDir is set,
// $XDG_CONFIG_HOME/opencode/opencode.json when XDG_CONFIG_HOME is set, or
// ~/.config/opencode/opencode.json.
func OpenCodeConfigPath(configDir string) (string, error) {
	if configDir != "" {
		return filepath.Join(configDir, "opencode.json"), nil
	}
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(xdg, "opencode", "opencode.json"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("home dir: %w", err)
	}
	return filepath.Join(home, ".config", "opencode", "opencode.json"), nil
}

// ConnectOpenCode merges the "snxwboard" remote MCP server entry into the
// OpenCode config file at path, preserving all other settings and MCP servers.
// It returns true when the file changed.
func ConnectOpenCode(path, addr, token string) (bool, error) {
	return editOpenCode(path, func(mcp map[string]any) {
		mcp[openCodeServerKey] = map[string]any{
			"type":    "remote",
			"url":     "http://" + addr + mcpEndpointPath,
			"enabled": true,
			"headers": map[string]any{
				"Authorization": "Bearer " + token,
			},
		}
	})
}

// DisconnectOpenCode removes the "snxwboard" remote MCP entry from path.
func DisconnectOpenCode(path string) (bool, error) {
	return editOpenCode(path, func(mcp map[string]any) {
		delete(mcp, openCodeServerKey)
	})
}

func editOpenCode(path string, edit func(mcp map[string]any)) (bool, error) {
	if real, err := filepath.EvalSymlinks(path); err == nil {
		path = real
	}
	before, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, fmt.Errorf("read %s: %w", path, err)
	}
	settings, err := decodeSettings(path, before)
	if err != nil {
		return false, err
	}
	original, _ := decodeSettings(path, before)

	mcp, _ := settings["mcp"].(map[string]any)
	if mcp == nil {
		mcp = map[string]any{}
	}
	edit(mcp)
	if len(mcp) == 0 {
		delete(settings, "mcp")
	} else {
		settings["mcp"] = mcp
	}

	if reflect.DeepEqual(original, settings) {
		return false, nil
	}

	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(settings); err != nil {
		return false, fmt.Errorf("encode opencode config: %w", err)
	}
	after := buf.Bytes()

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
