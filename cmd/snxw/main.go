package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strings"
	"syscall"
	"time"

	"github.com/snxwfairies/snxwboard/internal/adapter/opencode"
	"github.com/snxwfairies/snxwboard/internal/config"
	"github.com/snxwfairies/snxwboard/internal/fold"
	"github.com/snxwfairies/snxwboard/internal/server"
	"github.com/snxwfairies/snxwboard/internal/store"
	cloudsync "github.com/snxwfairies/snxwboard/internal/sync"
)

var version = ""

func init() {
	if version != "" {
		return
	}
	version = "dev"
	if bi, ok := debug.ReadBuildInfo(); ok && bi.Main.Version != "" && bi.Main.Version != "(devel)" {
		version = bi.Main.Version
	}
}

const usage = `snxw — local event daemon for coding agents

usage:
  snxw login               connect this machine to snxwboard without copying secrets
  snxw logout              forget the saved cloud connection for this machine
  snxw up                  run the daemon in the foreground (HTTP API, UI, POST /mcp)
  snxw status              print daemon health and cloud connection status
  snxw open                open the board in your browser, signed in
  snxw token               print the auth token
  snxw emit <kind> [json]  post an event to the daemon
  snxw mcp                 serve the board to an MCP client over stdio
  snxw connect claude [--project DIR] [--config-dir DIR]
                           add HTTP hooks to Claude Code settings (auto-reports sessions)
  snxw connect codex [--config-dir DIR]
                           register POST /mcp in Codex config.toml (MCP tools only; does not auto-push events)
  snxw connect opencode [--config-dir DIR]
                           register POST /mcp in opencode.json (MCP tools only; set OPENCODE_SERVER_URL for live SSE sessions)
  snxw connect cursor [--project DIR] [--config-dir DIR]
                           register POST /mcp in Cursor mcp.json (MCP tools and handoffs)
  snxw disconnect <claude|codex|opencode|cursor> [--project DIR] [--config-dir DIR]
                           remove snxwboard from the agent config
  snxw handoff create|list|pickup|complete
                           manage local structured handoffs and leases
  snxw version             print the version

environment:
  SNXW_HOME                data directory (default: user config dir + /snxw)
  SNXW_ADDR                listen address (default: 127.0.0.1:7766)
  SNXW_ALLOW_REMOTE=1      opt in to non-loopback bind and Host/Origin headers
  CLAUDE_CONFIG_DIR        default Claude Code profile directory
  CODEX_HOME               default Codex config directory
  XDG_CONFIG_HOME          base config dir for OpenCode ($XDG_CONFIG_HOME/opencode)
  OPENCODE_SERVER_URL      opencode serve URL required to stream live OpenCode sessions over SSE
  OPENCODE_SERVER_PASSWORD optional bearer token for OPENCODE_SERVER_URL
  SNXW_CLOUD_URL           hosted control plane URL (saved by snxw login in cloud.env; env overrides)
  SNXW_CLOUD_TOKEN         bearer token for presence, inbox stream and message ack
  SNXW_OPS_SECRET          HMAC-SHA256 secret for POST /v1/ops/events
  SNXW_HANDLE              agent handle on the control plane (e.g. @builder-1)
  SNXW_MACHINE_ID          stable machine identifier reported in presence and ops events
`

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "snxw:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		fmt.Print(usage)
		return nil
	}
	switch args[0] {
	case "login":
		return runLogin(args[1:])
	case "logout":
		return runLogout()
	case "up":
		return runUp()
	case "status":
		return runStatus()
	case "mcp":
		return runMCP()
	case "emit":
		return runEmit(args[1:])
	case "open":
		return runOpen()
	case "token":
		cfg, err := config.Load()
		if err != nil {
			return err
		}
		fmt.Println(cfg.Token)
		return nil
	case "connect":
		return runConnect(args[1:], true)
	case "disconnect":
		return runConnect(args[1:], false)
	case "handoff":
		return runHandoff(args[1:])
	case "version", "--version", "-v":
		fmt.Println(version)
		return nil
	default:
		return fmt.Errorf("unknown command %q\n\n%s", args[0], usage)
	}
}

func runUp() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))

	st, err := store.Open(filepath.Join(cfg.Dir, "events.db"))
	if err != nil {
		return err
	}
	defer st.Close()

	var (
		srv    *server.Server
		bridge *cloudsync.Bridge
	)

	srv = server.New(server.Options{
		Store:      st,
		Token:      cfg.Token,
		Version:    version,
		Logger:     logger,
		StaleAfter: staleAfter(logger),
		OnFlush: func(events []store.Event, sessions []fold.Session) {
			bridge.Enqueue(events, sessions)
		},
	})

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if cloudCfg := cloudsync.LoadConfig(cfg.Dir); cloudCfg.Enabled() {
		bridge = cloudsync.New(cloudCfg, cloudsync.Options{
			Sessions: func(ctx context.Context) ([]fold.Session, error) {
				return srv.SessionsSnapshot(ctx)
			},
			Ingest: func(_ context.Context, ev store.Event) error {
				if !srv.EnqueueEvent(ev) {
					return errors.New("ingest buffer full")
				}
				return nil
			},
			ConnectedAgents: connectedAgentNames,
			Logger:          logger,
		})
		bridge.Start(ctx)
		defer bridge.Stop()
		logger.Info("cloud sync bridge enabled", "url", cloudCfg.CloudURL, "handle", cloudCfg.Handle, "machine_id", cloudCfg.MachineID)
	}

	if ocURL := strings.TrimSpace(os.Getenv("OPENCODE_SERVER_URL")); ocURL != "" {
		ocSub := opencode.NewSubscriber(opencode.Options{
			URL:      ocURL,
			Password: strings.TrimSpace(os.Getenv("OPENCODE_SERVER_PASSWORD")),
			OnEvent: func(ev store.Event) {
				srv.EnqueueEvent(ev)
			},
			Logger: logger,
		})
		ocSub.Start(ctx)
		defer ocSub.Stop()
		logger.Info("opencode sse subscriber enabled", "url", ocURL)
	}

	logger.Info("snxw starting", "version", version, "dir", cfg.Dir, "addr", cfg.Addr)
	return srv.Serve(ctx, cfg.Addr)
}

func runStatus() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	resp, err := httpClient().Get("http://" + cfg.Addr + "/healthz")
	if err != nil {
		return fmt.Errorf("daemon not reachable at %s: %w", cfg.Addr, err)
	}
	defer resp.Body.Close()

	var health struct {
		OK      bool   `json:"ok"`
		Version string `json:"version"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<16)).Decode(&health); err != nil {
		return fmt.Errorf("read health: %w", err)
	}
	if !health.OK {
		return errors.New("daemon unhealthy")
	}
	fmt.Printf("ok snxw %s (%s)\n", health.Version, cfg.Addr)
	cloudCfg := cloudsync.LoadConfig(cfg.Dir)
	if cloudCfg.Enabled() {
		fmt.Printf("cloud: %s @ %s\n", cloudCfg.Handle, cloudCfg.CloudURL)
	} else {
		fmt.Println("cloud: not connected (run snxw login)")
	}
	return nil
}

func runEmit(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: snxw emit <kind> [json]")
	}
	var body json.RawMessage
	if len(args) > 1 {
		raw := strings.Join(args[1:], " ")
		if !json.Valid([]byte(raw)) {
			return errors.New("body must be valid JSON")
		}
		body = json.RawMessage(raw)
	}

	payload, err := json.Marshal(map[string]any{
		"source":  "cli",
		"session": "",
		"kind":    args[0],
		"body":    body,
	})
	if err != nil {
		return err
	}

	cfg, err := config.Load()
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, "http://"+cfg.Addr+"/v1/events", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+cfg.Token)
	req.Header.Set("Content-Type", "application/json")

	resp, err := httpClient().Do(req)
	if err != nil {
		return fmt.Errorf("daemon not reachable at %s: %w", cfg.Addr, err)
	}
	defer resp.Body.Close()

	msg, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	if resp.StatusCode != http.StatusAccepted {
		return fmt.Errorf("ingest failed: %s: %s", resp.Status, strings.TrimSpace(string(msg)))
	}
	fmt.Printf("accepted %s\n", bytes.TrimSpace(msg))
	return nil
}

func httpClient() *http.Client {
	return &http.Client{Timeout: 10 * time.Second}
}

func staleAfter(logger *slog.Logger) time.Duration {
	v := os.Getenv("SNXW_STALE_AFTER")
	if v == "" {
		return 0
	}
	if v == "off" {
		return -1
	}
	d, err := time.ParseDuration(v)
	if err != nil || d <= 0 {
		logger.Warn("ignoring SNXW_STALE_AFTER", "value", v)
		return 0
	}
	return d
}
