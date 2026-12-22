package connect

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestCursorConfigPath(t *testing.T) {
	proj := filepath.Join(t.TempDir(), "repo")
	got, err := CursorConfigPath(proj, "")
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(proj, ".cursor", "mcp.json"); got != want {
		t.Fatalf("CursorConfigPath(project) = %q, want %q", got, want)
	}

	custom := filepath.Join(t.TempDir(), "cursor-custom")
	got, err = CursorConfigPath("", custom)
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(custom, "mcp.json"); got != want {
		t.Fatalf("CursorConfigPath(configDir) = %q, want %q", got, want)
	}

	home := filepath.Join(t.TempDir(), "home")
	t.Setenv("HOME", home)
	got, err = CursorConfigPath("", "")
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(home, ".cursor", "mcp.json"); got != want {
		t.Fatalf("CursorConfigPath(default) = %q, want %q", got, want)
	}
}

func TestConnectCursorMergesAndIsIdempotent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mcp.json")
	existing := `{
  "mcpServers": {
    "other-server": {
      "url": "http://127.0.0.1:9000/mcp"
    }
  }
}`
	if err := os.WriteFile(path, []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}

	changed, err := ConnectCursor(path, "127.0.0.1:7766", "tok1")
	if err != nil || !changed {
		t.Fatalf("connect: changed=%v err=%v", changed, err)
	}

	m := readSettings(t, path)
	servers := m["mcpServers"].(map[string]any)
	if _, ok := servers["other-server"]; !ok {
		t.Fatal("existing mcpServers entry lost")
	}
	snxw := servers["snxwboard"].(map[string]any)
	if snxw["url"] != "http://127.0.0.1:7766/mcp" {
		t.Fatalf("url = %v", snxw["url"])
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

	if changed, err := ConnectCursor(path, "127.0.0.1:7766", "tok1"); err != nil || changed {
		t.Fatalf("second connect: changed=%v err=%v, want no change", changed, err)
	}

	if changed, err := ConnectCursor(path, "127.0.0.1:7766", "tok2"); err != nil || !changed {
		t.Fatalf("token refresh: changed=%v err=%v", changed, err)
	}
	if b, _ := os.ReadFile(path); strings.Contains(string(b), "tok1") || !strings.Contains(string(b), "tok2") {
		t.Fatalf("token not refreshed:\n%s", b)
	}
	if bak, _ := os.ReadFile(path + ".snxw.bak"); string(bak) != existing {
		t.Fatal("backup overwritten on second write")
	}

	if changed, err := DisconnectCursor(path); err != nil || !changed {
		t.Fatalf("disconnect: changed=%v err=%v", changed, err)
	}
	m = readSettings(t, path)
	servers = m["mcpServers"].(map[string]any)
	if _, ok := servers["snxwboard"]; ok {
		t.Fatal("snxwboard still present after disconnect")
	}
	if _, ok := servers["other-server"]; !ok {
		t.Fatal("other-server lost after disconnect")
	}
}

func TestConnectCursorRefusesInvalidJSON(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mcp.json")
	if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ConnectCursor(path, "127.0.0.1:7766", "tok1"); err == nil {
		t.Fatal("expected error for invalid JSON")
	}
}

func TestDisconnectCursorNoOpWhenMissing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mcp.json")
	if changed, err := DisconnectCursor(path); err != nil || changed {
		t.Fatalf("changed=%v err=%v", changed, err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("disconnect created mcp.json")
	}
}
