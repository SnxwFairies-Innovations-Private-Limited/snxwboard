package connect

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestOpenCodeConfigPath(t *testing.T) {
	explicit := filepath.Join(t.TempDir(), "oc")
	got, err := OpenCodeConfigPath(explicit)
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(explicit, "opencode.json"); got != want {
		t.Fatalf("OpenCodeConfigPath(explicit) = %q, want %q", got, want)
	}

	xdg := filepath.Join(t.TempDir(), "xdg")
	t.Setenv("XDG_CONFIG_HOME", xdg)
	got, err = OpenCodeConfigPath("")
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(xdg, "opencode", "opencode.json"); got != want {
		t.Fatalf("OpenCodeConfigPath(xdg) = %q, want %q", got, want)
	}
}

func TestConnectOpenCodeMergesAndIsIdempotent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "opencode.json")
	existing := `{
  "theme": "dark",
  "mcp": {
    "other-mcp": {
      "type": "remote",
      "url": "http://127.0.0.1:8788/mcp"
    }
  }
}`
	if err := os.WriteFile(path, []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}

	changed, err := ConnectOpenCode(path, "127.0.0.1:7766", "tok1")
	if err != nil || !changed {
		t.Fatalf("connect: changed=%v err=%v", changed, err)
	}

	m := readSettings(t, path)
	if m["theme"] != "dark" {
		t.Fatal("unrelated setting lost")
	}
	mcpMap := m["mcp"].(map[string]any)
	if _, ok := mcpMap["other-mcp"]; !ok {
		t.Fatal("existing mcp server other-mcp lost")
	}
	snxw := mcpMap["snxwboard"].(map[string]any)
	if snxw["type"] != "remote" || snxw["url"] != "http://127.0.0.1:7766/mcp" || snxw["enabled"] != true {
		t.Fatalf("snxwboard entry = %#v", snxw)
	}
	headers := snxw["headers"].(map[string]any)
	if headers["Authorization"] != "Bearer tok1" {
		t.Fatalf("Authorization = %v", headers["Authorization"])
	}

	if fi, _ := os.Stat(path); runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o, want 600", fi.Mode().Perm())
	}
	if bak, err := os.ReadFile(path + ".snxw.bak"); err != nil || string(bak) != existing {
		t.Fatalf("backup mismatch: err=%v", err)
	}

	// Idempotent second connect.
	if changed, err := ConnectOpenCode(path, "127.0.0.1:7766", "tok1"); err != nil || changed {
		t.Fatalf("second connect: changed=%v err=%v, want no change", changed, err)
	}

	// Token refresh updates entry without altering backup.
	if changed, err := ConnectOpenCode(path, "127.0.0.1:7766", "tok2"); err != nil || !changed {
		t.Fatalf("token refresh: changed=%v err=%v", changed, err)
	}
	if b, _ := os.ReadFile(path); strings.Contains(string(b), "tok1") || !strings.Contains(string(b), "tok2") {
		t.Fatalf("token not refreshed:\n%s", b)
	}
	if bak, _ := os.ReadFile(path + ".snxw.bak"); string(bak) != existing {
		t.Fatal("backup overwritten on second write")
	}

	// Disconnect removes only snxwboard, keeping other-mcp.
	if changed, err := DisconnectOpenCode(path); err != nil || !changed {
		t.Fatalf("disconnect: changed=%v err=%v", changed, err)
	}
	m = readSettings(t, path)
	mcpMap = m["mcp"].(map[string]any)
	if _, ok := mcpMap["snxwboard"]; ok {
		t.Fatal("snxwboard still present after disconnect")
	}
	if _, ok := mcpMap["other-mcp"]; !ok {
		t.Fatal("other-mcp lost after disconnect")
	}
}

func TestDisconnectOpenCodeNoOpWhenMissing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "opencode.json")
	if changed, err := DisconnectOpenCode(path); err != nil || changed {
		t.Fatalf("changed=%v err=%v", changed, err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("disconnect created opencode.json")
	}
}
