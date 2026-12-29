package config

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestCloudEnvRoundTripAndPermissions(t *testing.T) {
	dir := t.TempDir()
	want := CloudEnv{
		CloudURL:   "https://api.example.com",
		CloudToken: "snxd_test_token_value",
		OpsSecret:  "test_ops_secret_value",
		Handle:     "@laptop",
		MachineID:  "machine-1234",
		DeviceID:   "dev_1234",
	}
	if err := SaveCloudEnv(dir, want); err != nil {
		t.Fatalf("SaveCloudEnv: %v", err)
	}
	info, err := os.Stat(CloudEnvPath(dir))
	if err != nil {
		t.Fatalf("stat cloud.env: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("cloud.env mode = %o, want 600", info.Mode().Perm())
	}
	got, err := LoadCloudEnv(dir)
	if err != nil {
		t.Fatalf("LoadCloudEnv: %v", err)
	}
	if got != want {
		t.Fatalf("LoadCloudEnv = %+v, want %+v", got, want)
	}
	want.Handle = "@desktop"
	if err := SaveCloudEnv(dir, want); err != nil {
		t.Fatalf("second SaveCloudEnv: %v", err)
	}
	got, err = LoadCloudEnv(dir)
	if err != nil {
		t.Fatalf("LoadCloudEnv after replace: %v", err)
	}
	if got.Handle != "@desktop" {
		t.Fatalf("handle = %q, want @desktop", got.Handle)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read dir: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "cloud.env" {
		t.Fatalf("expected only cloud.env after atomic write, got %v", entries)
	}
}

func TestCloudEnvMissingRemoveAndValidation(t *testing.T) {
	dir := t.TempDir()
	got, err := LoadCloudEnv(dir)
	if err != nil {
		t.Fatalf("LoadCloudEnv missing: %v", err)
	}
	if got != (CloudEnv{}) {
		t.Fatalf("missing cloud.env = %+v, want zero", got)
	}
	if err := RemoveCloudEnv(dir); err != nil {
		t.Fatalf("RemoveCloudEnv missing: %v", err)
	}
	if err := SaveCloudEnv(dir, CloudEnv{CloudURL: "https://api.example.com"}); err != nil {
		t.Fatalf("SaveCloudEnv: %v", err)
	}
	if err := RemoveCloudEnv(dir); err != nil {
		t.Fatalf("RemoveCloudEnv: %v", err)
	}
	if loaded, err := LoadCloudEnv(dir); err != nil || loaded != (CloudEnv{}) {
		t.Fatalf("after remove = %+v err=%v", loaded, err)
	}
	if err := SaveCloudEnv(dir, CloudEnv{Handle: "@bad\ninjected"}); err == nil {
		t.Fatal("expected newline value to be rejected")
	}
	if err := SaveCloudEnv(dir, CloudEnv{Handle: "@bad\x00"}); err == nil {
		t.Fatal("expected NUL value to be rejected")
	}
}

func TestCloudEnvRefusesSymlinkTarget(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink permissions vary on windows")
	}
	dir := t.TempDir()
	target := filepath.Join(dir, "important.txt")
	if err := os.WriteFile(target, []byte("do not overwrite"), 0o600); err != nil {
		t.Fatalf("write target: %v", err)
	}
	if err := os.Symlink(target, CloudEnvPath(dir)); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if err := SaveCloudEnv(dir, CloudEnv{CloudURL: "https://evil.example.com"}); err == nil {
		t.Fatal("expected SaveCloudEnv to refuse a symlink target")
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("read target: %v", err)
	}
	if string(raw) != "do not overwrite" {
		t.Fatalf("target was modified: %q", raw)
	}
}

func TestLoadCloudEnvRejectsSymlinkAndWrongMode(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink and POSIX permissions vary on windows")
	}
	dir := t.TempDir()
	target := filepath.Join(dir, "secret.txt")
	if err := os.WriteFile(target, []byte("SNXW_CLOUD_URL=https://example.com\n"), 0o600); err != nil {
		t.Fatalf("write target: %v", err)
	}
	if err := os.Symlink(target, CloudEnvPath(dir)); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, err := LoadCloudEnv(dir); err == nil {
		t.Fatal("expected LoadCloudEnv to reject a symlink")
	}
	if err := os.Remove(CloudEnvPath(dir)); err != nil {
		t.Fatalf("remove symlink: %v", err)
	}
	if err := os.WriteFile(CloudEnvPath(dir), []byte("SNXW_CLOUD_URL=https://example.com\n"), 0o644); err != nil {
		t.Fatalf("write bad mode: %v", err)
	}
	if _, err := LoadCloudEnv(dir); err == nil {
		t.Fatal("expected LoadCloudEnv to reject mode 0644")
	}
	if err := os.Chmod(CloudEnvPath(dir), 0o600); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	loaded, err := LoadCloudEnv(dir)
	if err != nil {
		t.Fatalf("LoadCloudEnv after chmod: %v", err)
	}
	if loaded.CloudURL != "https://example.com" {
		t.Fatalf("cloud URL = %q", loaded.CloudURL)
	}
}

func TestLoadOrCreateMachineIDStableAndPrivate(t *testing.T) {
	dir := t.TempDir()
	first, err := LoadOrCreateMachineID(dir)
	if err != nil {
		t.Fatalf("first LoadOrCreateMachineID: %v", err)
	}
	if first == "" || strings.ContainsAny(first, "\r\n ") {
		t.Fatalf("invalid machine id %q", first)
	}
	second, err := LoadOrCreateMachineID(dir)
	if err != nil {
		t.Fatalf("second LoadOrCreateMachineID: %v", err)
	}
	if first != second {
		t.Fatalf("machine id changed: %q -> %q", first, second)
	}
	path := filepath.Join(dir, "machine_id")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat machine_id: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("machine_id mode = %o, want 600", info.Mode().Perm())
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read machine_id: %v", err)
	}
	if strings.TrimSpace(string(raw)) != first {
		t.Fatalf("machine_id file = %q, want %q", raw, first)
	}
}
