package connect

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestCodexConfigPath(t *testing.T) {
	t.Setenv("CODEX_HOME", "")

	// Explicit --config-dir wins over everything.
	explicit := filepath.Join(t.TempDir(), "custom-codex")
	got, err := CodexConfigPath(explicit)
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(explicit, "config.toml"); got != want {
		t.Fatalf("CodexConfigPath(explicit) = %q, want %q", got, want)
	}

	// CODEX_HOME env var is respected when configDir is empty.
	envDir := filepath.Join(t.TempDir(), "env-codex")
	t.Setenv("CODEX_HOME", envDir)
	got, err = CodexConfigPath("")
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(envDir, "config.toml"); got != want {
		t.Fatalf("CodexConfigPath(env) = %q, want %q", got, want)
	}
}

func TestConnectCodexMergesWithoutClobberingAndIsIdempotent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.toml")
	existing := `# user codex config
model = "default"

[mcp_servers.other]
url = "http://127.0.0.1:9999/mcp"

[profiles.fast]
approval_policy = "never"
`
	if err := os.WriteFile(path, []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}

	changed, err := ConnectCodex(path, "127.0.0.1:7766", "tok1")
	if err != nil || !changed {
		t.Fatalf("connect: changed=%v err=%v", changed, err)
	}

	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	got := string(b)
	for _, want := range []string{
		`# user codex config`,
		`model = "default"`,
		`[mcp_servers.other]`,
		`[profiles.fast]`,
		`[mcp_servers.snxwboard]`,
		`url = "http://127.0.0.1:7766/mcp"`,
		`Authorization = "Bearer tok1"`,
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in config.toml:\n%s", want, got)
		}
	}

	if fi, _ := os.Stat(path); runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o, want 600", fi.Mode().Perm())
	}
	if bak, err := os.ReadFile(path + ".snxw.bak"); err != nil || string(bak) != existing {
		t.Fatalf("backup mismatch: err=%v bak=%q", err, string(bak))
	}

	// Second connect with identical addr/token is a no-op.
	if changed, err := ConnectCodex(path, "127.0.0.1:7766", "tok1"); err != nil || changed {
		t.Fatalf("second connect: changed=%v err=%v, want no change", changed, err)
	}

	// Updating token replaces the section in place without duplicating it.
	if changed, err := ConnectCodex(path, "127.0.0.1:7766", "tok2"); err != nil || !changed {
		t.Fatalf("token update: changed=%v err=%v", changed, err)
	}
	b, _ = os.ReadFile(path)
	got = string(b)
	if strings.Contains(got, "tok1") || strings.Count(got, "[mcp_servers.snxwboard]") != 1 {
		t.Fatalf("stale or duplicate section:\n%s", got)
	}
	// Backup still holds original file before snxw ever touched it.
	if bak, _ := os.ReadFile(path + ".snxw.bak"); string(bak) != existing {
		t.Fatalf("backup overwritten: %q", string(bak))
	}

	// Disconnect removes only [mcp_servers.snxwboard].
	if changed, err := DisconnectCodex(path); err != nil || !changed {
		t.Fatalf("disconnect: changed=%v err=%v", changed, err)
	}
	b, _ = os.ReadFile(path)
	got = string(b)
	if strings.Contains(got, "snxwboard") {
		t.Fatalf("snxwboard still present after disconnect:\n%s", got)
	}
	for _, kept := range []string{`model = "default"`, `[mcp_servers.other]`, `[profiles.fast]`} {
		if !strings.Contains(got, kept) {
			t.Fatalf("existing section %q lost after disconnect:\n%s", kept, got)
		}
	}
}

func TestDisconnectCodexNoOpWhenMissingOrUnrelated(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "config.toml")
	if changed, err := DisconnectCodex(missing); err != nil || changed {
		t.Fatalf("missing file: changed=%v err=%v", changed, err)
	}
	if _, err := os.Stat(missing); !os.IsNotExist(err) {
		t.Fatal("disconnect created missing config.toml")
	}

	unrelated := filepath.Join(t.TempDir(), "unrelated.toml")
	orig := "model = \"default\"\n"
	if err := os.WriteFile(unrelated, []byte(orig), 0o644); err != nil {
		t.Fatal(err)
	}
	if changed, err := DisconnectCodex(unrelated); err != nil || changed {
		t.Fatalf("unrelated file: changed=%v err=%v", changed, err)
	}
	if _, err := os.Stat(unrelated + ".snxw.bak"); err == nil {
		t.Fatal("backup created for no-op disconnect")
	}
}

func TestConnectCodexReplacesDottedKeysWithoutDuplicating(t *testing.T) {
	t.Run("root_dotted_keys", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "config.toml")
		existing := `model = "default"
mcp_servers.snxwboard.url = "http://127.0.0.1:9999/old"
mcp_servers.snxwboard.http_headers = { Authorization = "Bearer oldtok" }
reasoning_effort = "high"
`
		if err := os.WriteFile(path, []byte(existing), 0o644); err != nil {
			t.Fatal(err)
		}

		changed, err := ConnectCodex(path, "127.0.0.1:7766", "newtok")
		if err != nil || !changed {
			t.Fatalf("ConnectCodex: changed=%v err=%v", changed, err)
		}

		b, _ := os.ReadFile(path)
		got := string(b)
		if strings.Contains(got, "oldtok") || strings.Contains(got, "/old") {
			t.Fatalf("stale dotted key remained:\n%s", got)
		}
		if strings.Count(got, "snxwboard") != 1 {
			t.Fatalf("expected single snxwboard definition, got:\n%s", got)
		}
		// Sibling root key must remain before [mcp_servers.snxwboard].
		idxSibling := strings.Index(got, `reasoning_effort = "high"`)
		idxSection := strings.Index(got, `[mcp_servers.snxwboard]`)
		if idxSibling < 0 || idxSection < 0 || idxSibling > idxSection {
			t.Fatalf("sibling root key misplaced relative to section:\n%s", got)
		}

		// Idempotent on second connect.
		if changed, err := ConnectCodex(path, "127.0.0.1:7766", "newtok"); err != nil || changed {
			t.Fatalf("second connect: changed=%v err=%v, want no-op", changed, err)
		}
	})

	t.Run("dotted_keys_under_mcp_servers_table", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "config.toml")
		existing := `[mcp_servers]
snxwboard.url = "http://127.0.0.1:9999/old"
snxwboard.http_headers = { Authorization = "Bearer oldtok" }
other.url = "http://127.0.0.1:8888/mcp"
`
		if err := os.WriteFile(path, []byte(existing), 0o644); err != nil {
			t.Fatal(err)
		}

		changed, err := ConnectCodex(path, "127.0.0.1:7766", "newtok")
		if err != nil || !changed {
			t.Fatalf("ConnectCodex: changed=%v err=%v", changed, err)
		}

		b, _ := os.ReadFile(path)
		got := string(b)
		if strings.Contains(got, "oldtok") || strings.Count(got, "snxwboard") != 1 {
			t.Fatalf("duplicate or stale snxwboard entry:\n%s", got)
		}
		idxOther := strings.Index(got, `other.url = "http://127.0.0.1:8888/mcp"`)
		idxSection := strings.Index(got, `[mcp_servers.snxwboard]`)
		if idxOther < 0 || idxSection < 0 || idxOther > idxSection {
			t.Fatalf("sibling key swallowed into [mcp_servers.snxwboard]:\n%s", got)
		}
	})
}

func TestConnectCodexHandlesInlineTablesCleanly(t *testing.T) {
	t.Run("inline_table_under_mcp_servers_replaced", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "config.toml")
		existing := `[mcp_servers]
snxwboard = { url = "http://127.0.0.1:9999/old", http_headers = { Authorization = "Bearer oldtok" } }
other = { url = "http://127.0.0.1:8888/mcp" }
`
		if err := os.WriteFile(path, []byte(existing), 0o644); err != nil {
			t.Fatal(err)
		}

		changed, err := ConnectCodex(path, "127.0.0.1:7766", "newtok")
		if err != nil || !changed {
			t.Fatalf("ConnectCodex: changed=%v err=%v", changed, err)
		}

		b, _ := os.ReadFile(path)
		got := string(b)
		if strings.Contains(got, "oldtok") || strings.Count(got, "snxwboard") != 1 {
			t.Fatalf("duplicate or stale inline table:\n%s", got)
		}
		idxOther := strings.Index(got, `other = { url = "http://127.0.0.1:8888/mcp" }`)
		idxSection := strings.Index(got, `[mcp_servers.snxwboard]`)
		if idxOther < 0 || idxSection < 0 || idxOther > idxSection {
			t.Fatalf("sibling inline table swallowed into [mcp_servers.snxwboard]:\n%s", got)
		}
	})

	t.Run("root_dotted_inline_table_replaced", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "config.toml")
		existing := `model = "default"
mcp_servers.snxwboard = { url = "http://127.0.0.1:9999/old" }
`
		if err := os.WriteFile(path, []byte(existing), 0o644); err != nil {
			t.Fatal(err)
		}

		changed, err := ConnectCodex(path, "127.0.0.1:7766", "newtok")
		if err != nil || !changed {
			t.Fatalf("ConnectCodex: changed=%v err=%v", changed, err)
		}
		b, _ := os.ReadFile(path)
		got := string(b)
		if strings.Contains(got, "/old") || strings.Count(got, "snxwboard") != 1 {
			t.Fatalf("duplicate or stale root inline table:\n%s", got)
		}

		// Disconnect also removes an existing inline-table entry cleanly.
		if err := os.WriteFile(path, []byte(existing), 0o644); err != nil {
			t.Fatal(err)
		}
		if changed, err := DisconnectCodex(path); err != nil || !changed {
			t.Fatalf("DisconnectCodex on inline table: changed=%v err=%v", changed, err)
		}
		b, _ = os.ReadFile(path)
		if strings.Contains(string(b), "snxwboard") {
			t.Fatalf("snxwboard remained after disconnect:\n%s", string(b))
		}
	})

	t.Run("top_level_mcp_servers_inline_table_refused_cleanly", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "config.toml")
		existing := `mcp_servers = { snxwboard = { url = "http://127.0.0.1:9999/old" } }
`
		if err := os.WriteFile(path, []byte(existing), 0o644); err != nil {
			t.Fatal(err)
		}

		changed, err := ConnectCodex(path, "127.0.0.1:7766", "newtok")
		if err == nil || changed {
			t.Fatalf("expected clean refusal error, got changed=%v err=%v", changed, err)
		}
		b, _ := os.ReadFile(path)
		if string(b) != existing {
			t.Fatalf("file was modified despite refusal:\n%s", string(b))
		}
		if _, err := os.Stat(path + ".snxw.bak"); err == nil {
			t.Fatal("backup should not be created when refusing")
		}
	})
}
