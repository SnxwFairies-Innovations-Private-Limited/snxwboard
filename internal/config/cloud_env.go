package config

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

type CloudEnv struct {
	CloudURL   string
	CloudToken string
	OpsSecret  string
	Handle     string
	MachineID  string
	DeviceID   string
}

func CloudEnvPath(dir string) string {
	return filepath.Join(dir, "cloud.env")
}

func validateEnvValue(name, value string) error {
	if strings.ContainsAny(value, "\r\n\x00") {
		return fmt.Errorf("%s contains an invalid control character", name)
	}
	return nil
}

func writePrivateFile(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create config dir: %w", err)
	}
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing to write symlink %s", path)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("stat %s: %w", path, err)
	}
	tmp, err := os.CreateTemp(dir, ".snxw-tmp-*")
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}
	if err := tmp.Chmod(0o600); err != nil {
		cleanup()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return fmt.Errorf("sync temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("close temp file: %w", err)
	}
	if info, err := os.Lstat(path); err == nil && info.Mode()&os.ModeSymlink != 0 {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("refusing to write symlink %s", path)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("replace %s: %w", path, err)
	}
	return nil
}

func SaveCloudEnv(dir string, env CloudEnv) error {
	fields := []struct {
		key   string
		value string
	}{
		{"SNXW_CLOUD_URL", env.CloudURL},
		{"SNXW_CLOUD_TOKEN", env.CloudToken},
		{"SNXW_OPS_SECRET", env.OpsSecret},
		{"SNXW_HANDLE", env.Handle},
		{"SNXW_MACHINE_ID", env.MachineID},
		{"SNXW_DEVICE_ID", env.DeviceID},
	}
	var b strings.Builder
	for _, field := range fields {
		value := strings.TrimSpace(field.value)
		if err := validateEnvValue(field.key, value); err != nil {
			return err
		}
		fmt.Fprintf(&b, "%s=%s\n", field.key, value)
	}
	return writePrivateFile(CloudEnvPath(dir), []byte(b.String()))
}

func LoadCloudEnv(dir string) (CloudEnv, error) {
	path := CloudEnvPath(dir)
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return CloudEnv{}, nil
		}
		return CloudEnv{}, fmt.Errorf("stat cloud.env: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return CloudEnv{}, fmt.Errorf("refusing to read symlink %s", path)
	}
	if !info.Mode().IsRegular() {
		return CloudEnv{}, fmt.Errorf("cloud.env is not a regular file")
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		return CloudEnv{}, fmt.Errorf("cloud.env mode is %o, expected 600", info.Mode().Perm())
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return CloudEnv{}, nil
		}
		return CloudEnv{}, fmt.Errorf("read cloud.env: %w", err)
	}
	var env CloudEnv
	for _, rawLine := range strings.Split(string(data), "\n") {
		line := strings.TrimSpace(strings.TrimSuffix(rawLine, "\r"))
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		value = strings.TrimSpace(value)
		switch key {
		case "SNXW_CLOUD_URL":
			env.CloudURL = value
		case "SNXW_CLOUD_TOKEN":
			env.CloudToken = value
		case "SNXW_OPS_SECRET":
			env.OpsSecret = value
		case "SNXW_HANDLE":
			env.Handle = value
		case "SNXW_MACHINE_ID":
			env.MachineID = value
		case "SNXW_DEVICE_ID":
			env.DeviceID = value
		}
	}
	return env, nil
}

func RemoveCloudEnv(dir string) error {
	err := os.Remove(CloudEnvPath(dir))
	if err == nil || errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return fmt.Errorf("remove cloud.env: %w", err)
}

func sanitizeMachineHost(raw string) string {
	var b strings.Builder
	lastDash := false
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		ok := (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-'
		if ok {
			b.WriteRune(r)
			lastDash = false
			continue
		}
		if !lastDash {
			b.WriteByte('-')
			lastDash = true
		}
	}
	out := strings.Trim(b.String(), "-._")
	if len(out) > 48 {
		out = out[:48]
	}
	if out == "" {
		return "snxw-machine"
	}
	return out
}

func LoadOrCreateMachineID(dir string) (string, error) {
	path := filepath.Join(dir, "machine_id")
	if data, err := os.ReadFile(path); err == nil {
		if id := strings.TrimSpace(string(data)); id != "" {
			return id, nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("read machine_id: %w", err)
	}
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		host = "snxw-machine"
	}
	suffix := make([]byte, 4)
	if _, err := rand.Read(suffix); err != nil {
		return "", fmt.Errorf("generate machine id: %w", err)
	}
	id := sanitizeMachineHost(host) + "-" + hex.EncodeToString(suffix)
	if err := writePrivateFile(path, []byte(id+"\n")); err != nil {
		return "", err
	}
	return id, nil
}
