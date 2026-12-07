package connect

import (
	"fmt"
	"os"
	"path/filepath"
)

const openCodeServerKey = "snxwboard"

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

func ConnectOpenCode(path, addr, token string) (bool, error) {
	return editJSONSection(path, "mcp", "opencode config", func(mcp map[string]any) {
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

func DisconnectOpenCode(path string) (bool, error) {
	return editJSONSection(path, "mcp", "opencode config", func(mcp map[string]any) {
		delete(mcp, openCodeServerKey)
	})
}
