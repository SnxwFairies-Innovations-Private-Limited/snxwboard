package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/snxwfairies/snxwboard/internal/config"
	"github.com/snxwfairies/snxwboard/internal/mcpboard"
)

func runHandoff(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: snxw handoff <create|list|pickup|complete> [flags]")
	}
	switch args[0] {
	case "create":
		return runHandoffCreate(args[1:])
	case "list":
		return runHandoffList(args[1:])
	case "pickup":
		return runHandoffPickup(args[1:])
	case "complete":
		return runHandoffComplete(args[1:])
	default:
		return fmt.Errorf("unknown handoff command %q; expected create, list, pickup, or complete", args[0])
	}
}

func runHandoffCreate(args []string) error {
	fs := flag.NewFlagSet("handoff create", flag.ContinueOnError)
	repo := fs.String("repo", "", "repository name")
	branch := fs.String("branch", "", "branch name")
	title := fs.String("title", "", "handoff title")
	fromAgent := fs.String("from", "", "outgoing agent")
	session := fs.String("session", "", "outgoing session id")
	toAgent := fs.String("to", "", "incoming agent")
	gitHead := fs.String("git-head", "", "git commit SHA")
	summary := fs.String("summary", "", "summary of completed work")
	remaining := fs.String("remaining", "", "remaining tasks")
	rejected := fs.String("rejected", "", "rejected approaches")
	verification := fs.String("verification", "", "verification results")
	filesCSV := fs.String("files", "", "comma-separated relevant files")
	mirrorDir := fs.String("mirror-dir", "", "optional repository directory for .snxw/handoffs/<id>.md")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if strings.TrimSpace(*repo) == "" || strings.TrimSpace(*title) == "" {
		return errors.New("--repo and --title are required")
	}
	var files []string
	if strings.TrimSpace(*filesCSV) != "" {
		for _, part := range strings.Split(*filesCSV, ",") {
			if p := strings.TrimSpace(part); p != "" {
				files = append(files, p)
			}
		}
	}
	return handoffRequest(http.MethodPost, "/v1/handoffs", map[string]any{
		"repo":         *repo,
		"branch":       *branch,
		"title":        *title,
		"from_agent":   *fromAgent,
		"from_session": *session,
		"to_agent":     *toAgent,
		"git_head":     *gitHead,
		"summary":      *summary,
		"remaining":    *remaining,
		"rejected":     *rejected,
		"verification": *verification,
		"files":        files,
		"mirror_dir":   *mirrorDir,
	}, http.StatusCreated)
}

func runHandoffList(args []string) error {
	fs := flag.NewFlagSet("handoff list", flag.ContinueOnError)
	status := fs.String("status", "", "filter status: open, claimed, or done")
	repo := fs.String("repo", "", "filter repo substring")
	if err := fs.Parse(args); err != nil {
		return err
	}
	q := url.Values{}
	if *status != "" {
		q.Set("status", *status)
	}
	if *repo != "" {
		q.Set("repo", *repo)
	}
	path := "/v1/handoffs"
	if len(q) > 0 {
		path += "?" + q.Encode()
	}
	return handoffRequest(http.MethodGet, path, nil, http.StatusOK)
}

func runHandoffPickup(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: snxw handoff pickup <id> --agent <name> [--ttl 900] [--version N]")
	}
	id := args[0]
	fs := flag.NewFlagSet("handoff pickup", flag.ContinueOnError)
	agent := fs.String("agent", "", "claiming agent name")
	ttl := fs.Int("ttl", 900, "lease ttl in seconds")
	versionNum := fs.Int("version", 0, "optional expected version")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	if strings.TrimSpace(*agent) == "" {
		return errors.New("--agent is required")
	}
	return handoffRequest(http.MethodPost, "/v1/handoffs/"+url.PathEscape(id)+"/pickup", map[string]any{
		"agent":       *agent,
		"ttl_seconds": *ttl,
		"version":     *versionNum,
	}, http.StatusOK)
}

func runHandoffComplete(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: snxw handoff complete <id> --agent <name> [--summary S] [--verification S]")
	}
	id := args[0]
	fs := flag.NewFlagSet("handoff complete", flag.ContinueOnError)
	agent := fs.String("agent", "", "completing agent name")
	summary := fs.String("summary", "", "updated summary")
	verification := fs.String("verification", "", "verification results")
	force := fs.Bool("force", false, "complete even if leased by another agent")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	if strings.TrimSpace(*agent) == "" {
		return errors.New("--agent is required")
	}
	return handoffRequest(http.MethodPost, "/v1/handoffs/"+url.PathEscape(id)+"/complete", map[string]any{
		"agent":        *agent,
		"summary":      *summary,
		"verification": *verification,
		"force":        *force,
	}, http.StatusOK)
}

func handoffRequest(method, path string, body any, wantStatus int) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, "http://"+cfg.Addr+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+cfg.Token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := httpClient().Do(req)
	if err != nil {
		return fmt.Errorf("daemon not reachable at %s: %w", cfg.Addr, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != wantStatus {
		backend := mcpboard.NewHTTPBackend(cfg.Addr, cfg.Token)
		if err := backend.OutdatedDaemonError(context.Background(), req.URL.Path, resp.StatusCode, raw); err != nil {
			return err
		}
		return fmt.Errorf("%s %s failed: %s: %s", method, path, resp.Status, bytes.TrimSpace(raw))
	}
	fmt.Printf("%s\n", bytes.TrimSpace(raw))
	return nil
}
