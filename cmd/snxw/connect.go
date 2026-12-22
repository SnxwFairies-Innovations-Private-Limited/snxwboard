package main

import (
	"errors"
	"flag"
	"fmt"

	"github.com/snxwfairies/snxwboard/internal/config"
	"github.com/snxwfairies/snxwboard/internal/connect"
)

type connectTarget struct {
	label           string
	supportsProject bool
	resolvePath     func(project, configDir string) (string, error)
	connect         func(path, addr, token string) (bool, error)
	disconnect      func(path string) (bool, error)
	connectedNote   string
}

var connectTargets = map[string]connectTarget{
	"claude": {
		label:           "Claude Code",
		supportsProject: true,
		resolvePath:     connect.ClaudeSettingsPathWithConfigDir,
		connect:         connect.ConnectClaude,
		disconnect:      connect.DisconnectClaude,
		connectedNote:   "new sessions report to snxw; if the daemon is down, Claude Code carries on unaffected.",
	},
	"codex": {
		label:         "Codex",
		resolvePath:   func(_ string, configDir string) (string, error) { return connect.CodexConfigPath(configDir) },
		connect:       connect.ConnectCodex,
		disconnect:    connect.DisconnectCodex,
		connectedNote: "Codex now has access to snxwboard MCP tools over POST /mcp (sessions appear on the board only when snxw_ingest or snxw emit is called).",
	},
	"opencode": {
		label:         "OpenCode",
		resolvePath:   func(_ string, configDir string) (string, error) { return connect.OpenCodeConfigPath(configDir) },
		connect:       connect.ConnectOpenCode,
		disconnect:    connect.DisconnectOpenCode,
		connectedNote: "OpenCode now has access to snxwboard MCP tools over POST /mcp (set OPENCODE_SERVER_URL when running snxw up to stream live OpenCode sessions over SSE).",
	},
	"cursor": {
		label:           "Cursor",
		supportsProject: true,
		resolvePath:     connect.CursorConfigPath,
		connect:         connect.ConnectCursor,
		disconnect:      connect.DisconnectCursor,
		connectedNote:   "Cursor now has access to snxwboard MCP tools and handoffs over POST /mcp.",
	},
}

func runConnect(args []string, on bool) error {
	if len(args) == 0 {
		return errors.New("which agent? supported: claude, codex, opencode, cursor")
	}
	agent := args[0]
	fs := flag.NewFlagSet("connect", flag.ContinueOnError)
	project := fs.String("project", "", "edit project config instead of user settings (claude, cursor)")
	configDir := fs.String("config-dir", "", "override the agent config directory (e.g. ~/.claude-work, ~/.codex, ~/.config/opencode, ~/.cursor)")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}

	target, ok := connectTargets[agent]
	if !ok {
		return fmt.Errorf("unknown agent %q; supported: claude, codex, opencode, cursor", agent)
	}
	if *project != "" && !target.supportsProject {
		return errors.New("--project is only supported for claude and cursor")
	}

	path, err := target.resolvePath(*project, *configDir)
	if err != nil {
		return err
	}

	var changed bool
	if on {
		cfg, err := config.Load()
		if err != nil {
			return err
		}
		changed, err = target.connect(path, cfg.Addr, cfg.Token)
		if err != nil {
			return err
		}
	} else {
		changed, err = target.disconnect(path)
		if err != nil {
			return err
		}
	}

	switch {
	case !changed:
		fmt.Println("already up to date:", path)
	case on:
		fmt.Printf("connected %s: %s\n", target.label, path)
		fmt.Println(target.connectedNote)
	default:
		fmt.Printf("disconnected %s: %s\n", target.label, path)
	}
	return nil
}
