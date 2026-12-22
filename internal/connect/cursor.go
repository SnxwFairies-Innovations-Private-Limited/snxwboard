package connect

import (
	"fmt"
	"os"
	"path/filepath"
)

const cursorServerKey = "snxwboard"

func CursorConfigPath(projectDir, configDir string) (string, error) {
	if projectDir != "" {
		return filepath.Join(projectDir, ".cursor", "mcp.json"), nil
	}
	if configDir != "" {
		return filepath.Join(configDir, "mcp.json"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("home dir: %w", err)
	}
	return filepath.Join(home, ".cursor", "mcp.json"), nil
}

func ConnectCursor(path, addr, token string) (bool, error) {
	return editJSONSection(path, "mcpServers", "cursor mcp config", func(servers map[string]any) {
		servers[cursorServerKey] = map[string]any{
			"url": "http://" + addr + mcpEndpointPath,
			"headers": map[string]any{
				"Authorization": "Bearer " + token,
			},
		}
	})
}

func DisconnectCursor(path string) (bool, error) {
	return editJSONSection(path, "mcpServers", "cursor mcp config", func(servers map[string]any) {
		delete(servers, cursorServerKey)
	})
}
