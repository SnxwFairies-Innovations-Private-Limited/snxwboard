package main

import (
	"errors"
	"flag"
	"fmt"

	"github.com/snxwfairies/snxwboard/internal/config"
	"github.com/snxwfairies/snxwboard/internal/connect"
)

func runConnect(args []string, on bool) error {
	if len(args) == 0 {
		return errors.New("which agent? supported: claude, codex, opencode")
	}
	agent := args[0]
	fs := flag.NewFlagSet("connect", flag.ContinueOnError)
	project := fs.String("project", "", "edit DIR/.claude/settings.local.json instead of the user settings (claude only)")
	configDir := fs.String("config-dir", "", "override the agent config directory (e.g. ~/.claude-work, ~/.codex, ~/.config/opencode)")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}

	switch agent {
	case "claude":
		return runConnectClaude(on, *project, *configDir)
	case "codex":
		if *project != "" {
			return errors.New("--project is only supported for claude")
		}
		return runConnectCodex(on, *configDir)
	case "opencode":
		if *project != "" {
			return errors.New("--project is only supported for claude")
		}
		return runConnectOpenCode(on, *configDir)
	default:
		return fmt.Errorf("unknown agent %q; supported: claude, codex, opencode", agent)
	}
}

func runConnectClaude(on bool, project, configDir string) error {
	path, err := connect.ClaudeSettingsPathWithConfigDir(project, configDir)
	if err != nil {
		return err
	}
	var changed bool
	if on {
		cfg, err := config.Load()
		if err != nil {
			return err
		}
		changed, err = connect.ConnectClaude(path, cfg.Addr, cfg.Token)
		if err != nil {
			return err
		}
	} else {
		changed, err = connect.DisconnectClaude(path)
		if err != nil {
			return err
		}
	}
	switch {
	case !changed:
		fmt.Println("already up to date:", path)
	case on:
		fmt.Println("connected Claude Code:", path)
		fmt.Println("new sessions report to snxw; if the daemon is down, Claude Code carries on unaffected.")
	default:
		fmt.Println("disconnected Claude Code:", path)
	}
	return nil
}

func runConnectCodex(on bool, configDir string) error {
	path, err := connect.CodexConfigPath(configDir)
	if err != nil {
		return err
	}
	var changed bool
	if on {
		cfg, err := config.Load()
		if err != nil {
			return err
		}
		changed, err = connect.ConnectCodex(path, cfg.Addr, cfg.Token)
		if err != nil {
			return err
		}
	} else {
		changed, err = connect.DisconnectCodex(path)
		if err != nil {
			return err
		}
	}
	switch {
	case !changed:
		fmt.Println("already up to date:", path)
	case on:
		fmt.Println("connected Codex:", path)
		fmt.Println("Codex now has access to snxwboard MCP tools over POST /mcp (sessions appear on the board only when snxw_ingest or snxw emit is called).")
	default:
		fmt.Println("disconnected Codex:", path)
	}
	return nil
}

func runConnectOpenCode(on bool, configDir string) error {
	path, err := connect.OpenCodeConfigPath(configDir)
	if err != nil {
		return err
	}
	var changed bool
	if on {
		cfg, err := config.Load()
		if err != nil {
			return err
		}
		changed, err = connect.ConnectOpenCode(path, cfg.Addr, cfg.Token)
		if err != nil {
			return err
		}
	} else {
		changed, err = connect.DisconnectOpenCode(path)
		if err != nil {
			return err
		}
	}
	switch {
	case !changed:
		fmt.Println("already up to date:", path)
	case on:
		fmt.Println("connected OpenCode:", path)
		fmt.Println("OpenCode now has access to snxwboard MCP tools over POST /mcp (set OPENCODE_SERVER_URL when running snxw up to stream live OpenCode sessions over SSE).")
	default:
		fmt.Println("disconnected OpenCode:", path)
	}
	return nil
}
