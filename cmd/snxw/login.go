package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode"

	"github.com/snxwfairies/snxwboard/internal/config"
)

const (
	defaultCloudURL = "https://api.snxwboard.app"
	hostedMCPURL    = "https://mcp.snxwboard.app"
)

var (
	loginHTTPClient = &http.Client{Timeout: 30 * time.Second}
	loginPollWait   = func(ctx context.Context, d time.Duration) error {
		timer := time.NewTimer(d)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
			return nil
		}
	}
	browserOpener = func(goos, rawURL string) error {
		var cmd *exec.Cmd
		switch goos {
		case "darwin":
			cmd = exec.Command("open", rawURL)
		case "windows":
			cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", rawURL)
		default:
			cmd = exec.Command("xdg-open", rawURL)
		}
		return cmd.Start()
	}
	localToolLookPath = exec.LookPath
	localUserHomeDir  = os.UserHomeDir

	errLoginAlreadyInvalid = errors.New("login already invalid on the server")
)

type deviceStartResponse struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
}

type deviceGrant struct {
	CloudURL   string `json:"cloud_url"`
	CloudToken string `json:"cloud_token"`
	OpsSecret  string `json:"ops_secret"`
	Handle     string `json:"handle"`
	MachineID  string `json:"machine_id"`
	DeviceID   string `json:"device_id"`
	Workspace  string `json:"workspace_id"`
}

type devicePollError struct {
	Error struct {
		Code     string `json:"code"`
		Message  string `json:"message"`
		Interval int    `json:"interval"`
	} `json:"error"`
}

type loginOptions struct {
	url       string
	name      string
	noBrowser bool
	noConnect bool
	yes       bool
}

func runLogin(args []string) error {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	defaultURL := strings.TrimSpace(os.Getenv("SNXW_CLOUD_URL"))
	if defaultURL == "" {
		defaultURL = defaultCloudURL
	}
	opts := loginOptions{}
	fs.StringVar(&opts.url, "url", defaultURL, "hosted control plane URL")
	fs.StringVar(&opts.name, "name", "", "device display name")
	fs.BoolVar(&opts.noBrowser, "no-browser", false, "print the approval URL instead of opening a browser")
	fs.BoolVar(&opts.noConnect, "no-connect", false, "skip connecting detected local coding agents")
	fs.BoolVar(&opts.yes, "yes", false, "auto-confirm connecting detected local coding agents")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return loginWithContext(ctx, opts)
}

func isLoopbackHost(host string) bool {
	normalized := strings.ToLower(strings.Trim(strings.TrimSpace(host), "[]"))
	return normalized == "localhost" || normalized == "127.0.0.1" || normalized == "::1"
}

func validateSecureURL(parsed *url.URL) error {
	if parsed == nil || parsed.Host == "" {
		return errors.New("URL is missing a host")
	}
	if parsed.User != nil {
		return errors.New("URL must not include credentials")
	}
	switch strings.ToLower(parsed.Scheme) {
	case "https":
		return nil
	case "http":
		if isLoopbackHost(parsed.Hostname()) {
			return nil
		}
		return errors.New("URL must use https:// except for loopback hosts")
	default:
		return errors.New("URL must use https://")
	}
}

func normaliseCloudURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("cloud URL is required")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", errors.New("cloud URL must be a valid https:// URL")
	}
	if err := validateSecureURL(parsed); err != nil {
		return "", fmt.Errorf("cloud URL: %w", err)
	}
	return strings.TrimRight(parsed.String(), "/"), nil
}

func validateApprovalURL(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return errors.New("verification URL is empty")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return errors.New("verification URL is invalid")
	}
	return validateSecureURL(parsed)
}

func parseRetryAfterSeconds(raw string) (int, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, false
	}
	seconds, err := strconv.Atoi(trimmed)
	if err != nil || seconds < 0 {
		return 0, false
	}
	return seconds, true
}

func sanitizeTerminalText(value string) string {
	cleaned := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, value)
	if len(cleaned) > 500 {
		cleaned = cleaned[:500]
	}
	return cleaned
}

func loginWithContext(ctx context.Context, opts loginOptions) error {
	baseURL, err := normaliseCloudURL(opts.url)
	if err != nil {
		return err
	}
	dir, err := config.Dir()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create config dir: %w", err)
	}
	machineID, err := config.LoadOrCreateMachineID(dir)
	if err != nil {
		return err
	}
	deviceName := strings.TrimSpace(opts.name)
	if deviceName == "" {
		if host, herr := os.Hostname(); herr == nil {
			deviceName = strings.TrimSpace(host)
		}
	}
	if deviceName == "" {
		deviceName = "snxw-device"
	}
	if len(deviceName) > 120 {
		deviceName = deviceName[:120]
	}

	startBody, err := json.Marshal(map[string]string{
		"device_name": deviceName,
		"machine_id":  machineID,
		"os":          runtime.GOOS,
		"arch":        runtime.GOARCH,
	})
	if err != nil {
		return err
	}
	startReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/v1/auth/device/start", bytes.NewReader(startBody))
	if err != nil {
		return err
	}
	startReq.Header.Set("Content-Type", "application/json")
	startResp, err := loginHTTPClient.Do(startReq)
	if err != nil {
		return fmt.Errorf("start device login: %w", err)
	}
	defer startResp.Body.Close()
	if startResp.StatusCode != http.StatusOK {
		return fmt.Errorf("start device login: unexpected status %s: %s", startResp.Status, readSmallBody(startResp.Body))
	}
	var started deviceStartResponse
	if err := json.NewDecoder(io.LimitReader(startResp.Body, 1<<20)).Decode(&started); err != nil {
		return fmt.Errorf("decode device login response: %w", err)
	}
	if started.DeviceCode == "" || started.UserCode == "" || started.VerificationURIComplete == "" {
		return errors.New("device login response was incomplete")
	}
	if err := validateApprovalURL(started.VerificationURIComplete); err != nil {
		return fmt.Errorf("device login returned an unsafe verification URL: %w", err)
	}
	approvalURL := sanitizeTerminalText(started.VerificationURIComplete)
	userCode := sanitizeTerminalText(started.UserCode)

	fmt.Println("Open this URL to approve this device:")
	fmt.Printf("  %s\n\n", approvalURL)
	fmt.Printf("Device code: %s\n", userCode)
	if canOpenBrowser(runtime.GOOS, os.Getenv, opts.noBrowser) {
		_ = browserOpener(runtime.GOOS, started.VerificationURIComplete)
	}

	interval := time.Duration(started.Interval) * time.Second
	if interval <= 0 {
		interval = 5 * time.Second
	}

	var grant deviceGrant
	pendingPrinted := false
	transientFailures := 0
	var forcedWait time.Duration
	for {
		wait := interval
		if forcedWait > 0 {
			wait = forcedWait
			forcedWait = 0
		}
		if err := loginPollWait(ctx, wait); err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return fmt.Errorf("login cancelled: %w", err)
			}
			return err
		}
		pollBody, _ := json.Marshal(map[string]string{"device_code": started.DeviceCode})
		pollReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/v1/auth/device/poll", bytes.NewReader(pollBody))
		if err != nil {
			return err
		}
		pollReq.Header.Set("Content-Type", "application/json")
		pollResp, err := loginHTTPClient.Do(pollReq)
		if err != nil {
			if ctx.Err() != nil {
				return fmt.Errorf("login cancelled: %w", ctx.Err())
			}
			transientFailures++
			if transientFailures > 5 {
				return fmt.Errorf("poll device login: %w", err)
			}
			continue
		}
		raw, readErr := io.ReadAll(io.LimitReader(pollResp.Body, 1<<20))
		_ = pollResp.Body.Close()
		if readErr != nil {
			if ctx.Err() != nil {
				return fmt.Errorf("login cancelled: %w", ctx.Err())
			}
			transientFailures++
			if transientFailures > 5 {
				return fmt.Errorf("read device login response: %w", readErr)
			}
			continue
		}
		if pollResp.StatusCode == http.StatusTooManyRequests {
			transientFailures = 0
			if seconds, ok := parseRetryAfterSeconds(pollResp.Header.Get("Retry-After")); ok {
				if seconds < 1 {
					seconds = 1
				}
				if seconds > 60 {
					seconds = 60
				}
				retryAfter := time.Duration(seconds) * time.Second
				if retryAfter < interval {
					retryAfter = interval
				}
				forcedWait = retryAfter
			} else {
				interval += 5 * time.Second
				if interval > 60*time.Second {
					interval = 60 * time.Second
				}
			}
			continue
		}
		if pollResp.StatusCode >= 500 {
			transientFailures++
			if transientFailures > 5 {
				return fmt.Errorf("poll device login: unexpected status %s", pollResp.Status)
			}
			continue
		}
		transientFailures = 0
		if pollResp.StatusCode == http.StatusOK {
			if err := json.Unmarshal(raw, &grant); err != nil {
				return fmt.Errorf("decode device grant: %w", err)
			}
			break
		}
		var pollErr devicePollError
		if err := json.Unmarshal(raw, &pollErr); err != nil {
			return fmt.Errorf("poll device login: unexpected status %s", pollResp.Status)
		}
		switch pollErr.Error.Code {
		case "authorization_pending":
			if !pendingPrinted {
				fmt.Println("Waiting for approval in your browser…")
				pendingPrinted = true
			}
			if pollErr.Error.Interval > 0 {
				interval = time.Duration(pollErr.Error.Interval) * time.Second
			}
		case "slow_down":
			if pollErr.Error.Interval > 0 {
				interval = time.Duration(pollErr.Error.Interval) * time.Second
			} else {
				interval += 5 * time.Second
			}
		case "access_denied":
			return errors.New("device authorization was denied")
		case "expired_token":
			return errors.New("device code expired; run snxw login again")
		default:
			message := sanitizeTerminalText(strings.TrimSpace(pollErr.Error.Message))
			if message == "" {
				message = pollResp.Status
			}
			return fmt.Errorf("device login failed: %s", message)
		}
	}

	cloudURL := strings.TrimSpace(grant.CloudURL)
	if cloudURL == "" {
		cloudURL = baseURL
	}
	normalisedGrantURL, err := normaliseCloudURL(cloudURL)
	if err != nil {
		return fmt.Errorf("device grant returned an unsafe cloud URL: %w", err)
	}
	baseParsed, _ := url.Parse(baseURL)
	grantParsed, _ := url.Parse(normalisedGrantURL)
	if baseParsed == nil || grantParsed == nil ||
		strings.ToLower(baseParsed.Scheme) != strings.ToLower(grantParsed.Scheme) ||
		!strings.EqualFold(baseParsed.Host, grantParsed.Host) {
		return errors.New("device grant returned a cloud URL with a different origin")
	}
	cloudURL = normalisedGrantURL
	cloudEnv := config.CloudEnv{
		CloudURL:   cloudURL,
		CloudToken: grant.CloudToken,
		OpsSecret:  grant.OpsSecret,
		Handle:     grant.Handle,
		MachineID:  grant.MachineID,
		DeviceID:   grant.DeviceID,
	}
	if cloudEnv.MachineID == "" {
		cloudEnv.MachineID = machineID
	}
	if err := config.SaveCloudEnv(dir, cloudEnv); err != nil {
		return err
	}

	verifiedHandle, verifiedWorkspace, err := verifyCloudLogin(ctx, cloudURL, cloudEnv.CloudToken)
	if err != nil {
		return fmt.Errorf("verify cloud login: %w", err)
	}
	if verifiedHandle == "" {
		verifiedHandle = grant.Handle
	}
	if verifiedWorkspace == "" {
		verifiedWorkspace = grant.Workspace
	}
	fmt.Printf(
		"Connected as %s in workspace %s\n",
		sanitizeTerminalText(verifiedHandle),
		sanitizeTerminalText(verifiedWorkspace),
	)

	if !opts.noConnect {
		tools := detectLocalTools()
		if len(tools) > 0 {
			fmt.Printf("Detected local tools: %s\n", strings.Join(tools, ", "))
			connectThem := opts.yes
			if !connectThem {
				fmt.Printf("Connect %s to snxwboard now? [Y/n] ", strings.Join(tools, ", "))
				answer := make(chan bool, 1)
				go func(stdin io.Reader) { answer <- confirmDefaultYes(stdin) }(os.Stdin)
				select {
				case connectThem = <-answer:
				case <-ctx.Done():
				}
				if ctx.Err() != nil {
					return fmt.Errorf("login cancelled before connecting local tools (this device is already logged in): %w", ctx.Err())
				}
			}
			if connectThem {
				if cfg, lerr := config.Load(); lerr == nil {
					for _, tool := range tools {
						connectLocalTool(tool, cfg.Addr, cfg.Token)
					}
				}
			} else {
				fmt.Println("Skipped connecting local tools. Run `snxw connect <agent>` later.")
			}
		}
	}

	fmt.Printf("Hosted MCP URL: %s\n", hostedMCPURL)
	if daemonRunningAt(config.Addr()) {
		fmt.Printf("The snxw daemon is running at %s; restart it (`snxw up`) to use the new cloud connection.\n", config.Addr())
	} else {
		fmt.Println("Run `snxw up` to start syncing this device.")
	}
	return nil
}

func daemonRunningAt(addr string) bool {
	client := &http.Client{Timeout: time.Second}
	resp, err := client.Get("http://" + addr + "/healthz")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false
	}
	var body struct {
		OK bool `json:"ok"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<16)).Decode(&body); err != nil {
		return false
	}
	return body.OK
}

func readSmallBody(r io.Reader) string {
	raw, _ := io.ReadAll(io.LimitReader(r, 4096))
	return strings.TrimSpace(string(raw))
}

func verifyCloudLogin(ctx context.Context, baseURL, token string) (string, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/v1/auth/me", nil)
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := loginHTTPClient.Do(req)
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", "", fmt.Errorf("unexpected status %s: %s", resp.Status, readSmallBody(resp.Body))
	}
	var body struct {
		Handle      string `json:"handle"`
		WorkspaceID string `json:"workspace_id"`
		Workspace   string `json:"workspace"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&body); err != nil {
		return "", "", err
	}
	workspace := body.WorkspaceID
	if workspace == "" {
		workspace = body.Workspace
	}
	return body.Handle, workspace, nil
}

func revokeCloudDevice(ctx context.Context, env config.CloudEnv) error {
	if strings.TrimSpace(env.CloudURL) == "" || strings.TrimSpace(env.CloudToken) == "" {
		return nil
	}
	baseURL, err := normaliseCloudURL(env.CloudURL)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/v1/devices/self/revoke", nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+env.CloudToken)
	resp, err := loginHTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized {
		return errLoginAlreadyInvalid
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("unexpected status %s", resp.Status)
	}
	return nil
}

func runLogout(args ...string) error {
	if help, err := rejectArgs("logout", args); help || err != nil {
		return err
	}
	dir, err := config.Dir()
	if err != nil {
		return err
	}
	cloudEnv, err := config.LoadCloudEnv(dir)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	revokeErr := revokeCloudDevice(ctx, cloudEnv)
	alreadyInvalid := errors.Is(revokeErr, errLoginAlreadyInvalid)
	if alreadyInvalid {
		revokeErr = nil
	}
	if revokeErr != nil {
		revokeErr = fmt.Errorf("could not revoke the device token (%s): this device is still valid on the server; revoke it in the console and restart any running daemon", sanitizeTerminalText(revokeErr.Error()))
	}
	if err := config.RemoveCloudEnv(dir); err != nil {
		return errors.Join(err, revokeErr)
	}
	if revokeErr != nil {
		return fmt.Errorf("local login removed, but %w", revokeErr)
	}
	if alreadyInvalid {
		fmt.Println("The saved login was already invalid on the server.")
	}
	fmt.Println("Disconnected cloud sync from this device.")
	return nil
}

func canOpenBrowser(goos string, getenv func(string) string, noBrowser bool) bool {
	if noBrowser {
		return false
	}
	for _, key := range []string{"SSH_CONNECTION", "SSH_TTY", "SSH_CLIENT"} {
		if strings.TrimSpace(getenv(key)) != "" {
			return false
		}
	}
	switch goos {
	case "darwin", "windows":
		return true
	case "linux":
		return strings.TrimSpace(getenv("DISPLAY")) != "" || strings.TrimSpace(getenv("WAYLAND_DISPLAY")) != ""
	default:
		return false
	}
}

func confirmDefaultYes(r io.Reader) bool {
	reader := bufio.NewReader(r)
	line, err := reader.ReadString('\n')
	if err != nil && len(strings.TrimSpace(line)) == 0 {
		return false
	}
	answer := strings.ToLower(strings.TrimSpace(line))
	return answer == "" || answer == "y" || answer == "yes"
}

func detectLocalTools() []string {
	home, _ := localUserHomeDir()
	return detectLocalToolsIn(localToolLookPath, home, os.Getenv)
}

func detectLocalToolsIn(
	lookPath func(string) (string, error),
	home string,
	getenv func(string) string,
) []string {
	hasDir := func(path string) bool {
		if strings.TrimSpace(path) == "" {
			return false
		}
		info, err := os.Stat(path)
		return err == nil && info.IsDir()
	}
	hasLook := func(name string) bool {
		if lookPath == nil {
			return false
		}
		_, err := lookPath(name)
		return err == nil
	}
	claudeDir := strings.TrimSpace(getenv("CLAUDE_CONFIG_DIR"))
	if claudeDir == "" && home != "" {
		claudeDir = filepath.Join(home, ".claude")
	}
	codexDir := strings.TrimSpace(getenv("CODEX_HOME"))
	if codexDir == "" && home != "" {
		codexDir = filepath.Join(home, ".codex")
	}
	opencodeDir := ""
	if xdg := strings.TrimSpace(getenv("XDG_CONFIG_HOME")); xdg != "" {
		opencodeDir = filepath.Join(xdg, "opencode")
	} else if home != "" {
		opencodeDir = filepath.Join(home, ".config", "opencode")
	}
	cursorDir := ""
	if home != "" {
		cursorDir = filepath.Join(home, ".cursor")
	}
	checks := []struct {
		name string
		dir  string
	}{
		{"claude", claudeDir},
		{"codex", codexDir},
		{"opencode", opencodeDir},
		{"cursor", cursorDir},
	}
	found := make([]string, 0, len(checks))
	for _, check := range checks {
		if hasLook(check.name) || hasDir(check.dir) {
			found = append(found, check.name)
		}
	}
	return found
}

func connectedAgentNames() []string {
	return detectLocalTools()
}

func connectLocalTool(name, addr, token string) {
	target, ok := connectTargets[name]
	if !ok {
		return
	}
	path, err := target.resolvePath("", "")
	if err != nil {
		fmt.Printf("Skipped %s: %v\n", name, err)
		return
	}
	changed, err := target.connect(path, addr, token)
	if err != nil {
		fmt.Printf("Could not connect %s: %v\n", name, err)
		return
	}
	if changed {
		fmt.Printf("Connected %s: %s\n", target.label, path)
	} else {
		fmt.Printf("Already connected %s: %s\n", target.label, path)
	}
}
