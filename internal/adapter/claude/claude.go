package claude

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

var ErrUnsafeGitPath = errors.New("claude: unsafe git worktree path")

const maxGitMetaBytes = 4096

const Source = "claude"

const clip = 280

var Events = []string{
	"UserPromptSubmit", "PreToolUse", "PostToolUse",
	"PostToolUseFailure", "Notification", "PermissionRequest", "Stop",
	"StopFailure", "SubagentStart", "SubagentStop", "SessionEnd",
}

func Context(ev *Event, cwd string) {
	if cwd == "" {
		return
	}
	if _, ok := ev.Body["cwd"]; ok {
		return
	}
	ev.Body["cwd"] = clipText(cwd)
	if repo, branch := gitInfo(cwd); repo != "" {
		ev.Body["repo"] = repo
		ev.Body["branch"] = branch
	}
}

type Event struct {
	Session string
	Cwd     string
	Kind    string
	Body    map[string]any
}

type hookInput struct {
	SessionID      string          `json:"session_id"`
	Cwd            string          `json:"cwd"`
	HookEventName  string          `json:"hook_event_name"`
	Source         string          `json:"source"`
	Model          json.RawMessage `json:"model"`
	Prompt         string          `json:"prompt"`
	ToolName       string          `json:"tool_name"`
	ToolInput      map[string]any  `json:"tool_input"`
	ToolUseID      string          `json:"tool_use_id"`
	Error          string          `json:"error"`
	Message        string          `json:"message"`
	Title          string          `json:"title"`
	NotifType      string          `json:"notification_type"`
	LastAssistant  string          `json:"last_assistant_message"`
	Reason         string          `json:"reason"`
	AgentID        string          `json:"agent_id"`
	AgentType      string          `json:"agent_type"`
	PermissionMode string          `json:"permission_mode"`
}

var ErrSkip = errors.New("skip")

func Translate(raw []byte) (Event, error) {
	var in hookInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return Event{}, err
	}
	if in.SessionID == "" || in.HookEventName == "" {
		return Event{}, errors.New("session_id and hook_event_name required")
	}
	ev := Event{Session: in.SessionID, Cwd: in.Cwd, Body: map[string]any{}}
	put := func(k, v string) {
		if v != "" {
			ev.Body[k] = clipText(v)
		}
	}

	switch in.HookEventName {
	case "SessionStart":
		ev.Kind = "session.start"
		put("cwd", in.Cwd)
		put("start", in.Source)
		put("model", modelName(in.Model))
		repo, branch := gitInfo(in.Cwd)
		put("repo", repo)
		put("branch", branch)
		if repo == "" && in.Cwd != "" {
			put("title", filepath.Base(in.Cwd))
		}
	case "UserPromptSubmit":
		ev.Kind = "prompt.submit"
		put("prompt", in.Prompt)
	case "PreToolUse":
		ev.Kind = "tool.start"
		put("tool", in.ToolName)
		put("id", in.ToolUseID)
		put("arg", toolArg(in.ToolInput))
	case "PostToolUse":
		ev.Kind = "tool.end"
		put("tool", in.ToolName)
		put("id", in.ToolUseID)
		ev.Body["ok"] = true
	case "PostToolUseFailure":
		ev.Kind = "tool.end"
		put("tool", in.ToolName)
		put("id", in.ToolUseID)
		put("error", in.Error)
		ev.Body["ok"] = false
	case "Notification", "PermissionRequest":
		ev.Kind = "attention"
		put("reason", in.NotifType)
		put("title", in.Title)
		put("message", in.Message)
		if in.HookEventName == "PermissionRequest" {
			ev.Body["reason"] = "permission"
			put("tool", in.ToolName)
			put("arg", toolArg(in.ToolInput))
		}
		if in.NotifType == "idle_prompt" {
			return Event{}, ErrSkip
		}
	case "Stop":
		ev.Kind = "turn.end"
		put("last", in.LastAssistant)
	case "StopFailure":
		ev.Kind = "turn.end"
		put("error", in.Error)
		ev.Body["ok"] = false
	case "SubagentStart":
		ev.Kind = "subagent.start"
		put("agent", in.AgentType)
		put("id", in.AgentID)
	case "SubagentStop":
		ev.Kind = "subagent.end"
		put("agent", in.AgentType)
		put("id", in.AgentID)
	case "SessionEnd":
		ev.Kind = "session.end"
		put("reason", in.Reason)
	default:
		return Event{}, ErrSkip
	}
	return ev, nil
}

func toolArg(in map[string]any) string {
	for _, k := range []string{"command", "file_path", "path", "pattern", "url", "query", "description", "prompt"} {
		if s, ok := in[k].(string); ok && s != "" {
			return s
		}
	}
	return ""
}

func modelName(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var m struct {
		ID          string `json:"id"`
		DisplayName string `json:"display_name"`
	}
	if json.Unmarshal(raw, &m) == nil {
		if m.ID != "" {
			return m.ID
		}
		return m.DisplayName
	}
	return ""
}

func clipText(s string) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) <= clip {
		return s
	}
	r := []rune(s)
	return string(r[:clip-1]) + "…"
}

func gitInfo(cwd string) (repo, branch string) {
	if cwd == "" {
		return "", ""
	}
	dir := filepath.Clean(cwd)
	if !filepath.IsAbs(dir) {
		abs, err := filepath.Abs(dir)
		if err != nil {
			return "", ""
		}
		dir = filepath.Clean(abs)
	}
	for i := 0; i < 64; i++ {
		dirRoot, err := os.OpenRoot(dir)
		if err == nil {
			fi, statErr := dirRoot.Lstat(".git")
			if statErr == nil {
				if fi.Mode()&os.ModeSymlink != 0 {
					_ = dirRoot.Close()
					return filepath.Base(dir), ""
				}
				if fi.IsDir() {
					gitRoot, openErr := dirRoot.OpenRoot(".git")
					_ = dirRoot.Close()
					if openErr != nil {
						return filepath.Base(dir), ""
					}
					b := headBranchFromRoot(gitRoot)
					_ = gitRoot.Close()
					return filepath.Base(dir), b
				}
				if fi.Mode().IsRegular() {
					raw, readErr := readLimitedFromRoot(dirRoot, ".git", maxGitMetaBytes)
					_ = dirRoot.Close()
					if readErr != nil {
						return filepath.Base(dir), ""
					}
					gitDir, wtErr := resolveWorktreeGitDir(raw, dir)
					if wtErr != nil {
						return filepath.Base(dir), ""
					}
					return filepath.Base(dir), headBranch(gitDir)
				}
			}
			_ = dirRoot.Close()
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return "", ""
}

func readLimitedFromRoot(root *os.Root, name string, limit int64) ([]byte, error) {
	f, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	b, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, ErrUnsafeGitPath
	}
	return b, nil
}

func resolveWorktreeGitDir(raw []byte, dir string) (string, error) {
	text := strings.TrimSpace(string(raw))
	if text == "" || strings.ContainsAny(text, "\x00\r\n") {
		return "", ErrUnsafeGitPath
	}
	p, hasPrefix := strings.CutPrefix(text, "gitdir:")
	if !hasPrefix {
		return "", ErrUnsafeGitPath
	}
	p = strings.TrimSpace(p)
	if p == "" {
		return "", ErrUnsafeGitPath
	}
	if !filepath.IsAbs(p) {
		p = filepath.Join(dir, p)
	}
	p = filepath.Clean(p)

	wtName := filepath.Base(p)
	worktreesDir := filepath.Dir(p)
	dotGitDir := filepath.Dir(worktreesDir)
	repoRoot := filepath.Dir(dotGitDir)
	if filepath.Base(worktreesDir) != "worktrees" || filepath.Base(dotGitDir) != ".git" ||
		wtName == "" || wtName == "." || wtName == ".." ||
		strings.ContainsAny(wtName, `/\`) || !filepath.IsLocal(wtName) {
		return "", ErrUnsafeGitPath
	}

	evalWorktrees, err := filepath.EvalSymlinks(filepath.Join(repoRoot, ".git", "worktrees"))
	if err != nil {
		return "", ErrUnsafeGitPath
	}
	evalTarget, err := filepath.EvalSymlinks(p)
	if err != nil {
		return "", ErrUnsafeGitPath
	}
	rel, err := filepath.Rel(evalWorktrees, evalTarget)
	if err != nil || rel != wtName {
		return "", ErrUnsafeGitPath
	}

	rRoot, err := os.OpenRoot(repoRoot)
	if err != nil {
		return "", ErrUnsafeGitPath
	}
	defer func() { _ = rRoot.Close() }()
	if fi, err := rRoot.Lstat(".git"); err != nil || fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return "", ErrUnsafeGitPath
	}
	gRoot, err := rRoot.OpenRoot(".git")
	if err != nil {
		return "", ErrUnsafeGitPath
	}
	defer func() { _ = gRoot.Close() }()
	if fi, err := gRoot.Lstat("worktrees"); err != nil || fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return "", ErrUnsafeGitPath
	}
	wRoot, err := gRoot.OpenRoot("worktrees")
	if err != nil {
		return "", ErrUnsafeGitPath
	}
	defer func() { _ = wRoot.Close() }()
	if fi, err := wRoot.Lstat(wtName); err != nil || fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return "", ErrUnsafeGitPath
	}
	return filepath.Join(repoRoot, ".git", "worktrees", wtName), nil
}

func headBranch(gitDir string) string {
	if gitDir == "" {
		return ""
	}
	r, err := os.OpenRoot(gitDir)
	if err != nil {
		return ""
	}
	defer func() { _ = r.Close() }()
	return headBranchFromRoot(r)
}

func headBranchFromRoot(r *os.Root) string {
	fi, err := r.Lstat("HEAD")
	if err != nil || fi.Mode()&os.ModeSymlink != 0 || !fi.Mode().IsRegular() {
		return ""
	}
	b, err := readLimitedFromRoot(r, "HEAD", maxGitMetaBytes)
	if err != nil {
		return ""
	}
	head := strings.TrimSpace(string(b))
	if ref, ok := strings.CutPrefix(head, "ref: refs/heads/"); ok {
		return ref
	}
	if len(head) >= 7 {
		return head[:7]
	}
	return ""
}
