package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"time"
)

type Config struct {
	BaseURL      string `json:"base_url"`
	APIKey       string `json:"api_key"`
	DefaultDrive string `json:"default_drive"`
}

type MountRecord struct {
	MountPath     string    `json:"mount_path"`
	Drive         string    `json:"drive"`
	BaseURL       string    `json:"base_url"`
	Port          int       `json:"port"`
	PID           int       `json:"pid"`
	SharedProcess bool      `json:"shared_process,omitempty"`
	ReadOnly      bool      `json:"read_only"`
	CacheDir      string    `json:"cache_dir"`
	StartedAt     time.Time `json:"started_at"`
}

func ConfigDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(home, ".config", "opendrive")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	return dir, nil
}

func DefaultCacheDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	var dir string
	if runtime.GOOS == "darwin" {
		dir = filepath.Join(home, "Library", "Caches", "opendrive")
	} else {
		dir = filepath.Join(home, ".cache", "opendrive")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	return dir, nil
}

func DefaultMountBaseDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "OpenDrive"), nil
}

func Load() (*Config, error) {
	cfg := &Config{
		BaseURL:      "http://127.0.0.1:8787",
		DefaultDrive: "default",
	}
	dir, err := ConfigDir()
	if err == nil {
		path := filepath.Join(dir, "config.json")
		if data, rerr := os.ReadFile(path); rerr == nil {
			_ = json.Unmarshal(data, cfg)
		}
	}
	if v := os.Getenv("OPENDRIVE_URL"); v != "" {
		cfg.BaseURL = v
	}
	if v := os.Getenv("OPENDRIVE_API_KEY"); v != "" {
		cfg.APIKey = v
	} else if v := os.Getenv("FLASHDRIVE_API_KEY"); v != "" {
		cfg.APIKey = v
	}
	if v := os.Getenv("OPENDRIVE_DRIVE"); v != "" {
		cfg.DefaultDrive = v
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "http://127.0.0.1:8787"
	}
	if cfg.DefaultDrive == "" {
		cfg.DefaultDrive = "default"
	}
	return cfg, nil
}

func Save(cfg *Config) error {
	dir, err := ConfigDir()
	if err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "config.json"), data, 0o600)
}

func Clear() error {
	dir, err := ConfigDir()
	if err != nil {
		return err
	}
	err = os.Remove(filepath.Join(dir, "config.json"))
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

func mountsFile() (string, error) {
	dir, err := ConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "mounts.json"), nil
}

func LoadMounts() ([]MountRecord, error) {
	p, err := mountsFile()
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(p)
	if os.IsNotExist(err) {
		return []MountRecord{}, nil
	}
	if err != nil {
		return nil, err
	}
	var records []MountRecord
	if err := json.Unmarshal(data, &records); err != nil {
		return []MountRecord{}, nil
	}
	return records, nil
}

func SaveMounts(records []MountRecord) error {
	p, err := mountsFile()
	if err != nil {
		return err
	}
	data, err := json.MarshalIndent(records, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(p, data, 0o600)
}

var mountsMu sync.Mutex

func RegisterMount(rec MountRecord) error {
	mountsMu.Lock()
	defer mountsMu.Unlock()
	mounts, err := LoadMounts()
	if err != nil {
		return err
	}
	out := make([]MountRecord, 0, len(mounts)+1)
	for _, m := range mounts {
		if m.MountPath != rec.MountPath {
			out = append(out, m)
		}
	}
	out = append(out, rec)
	return SaveMounts(out)
}

func UnregisterMount(mountPath string) error {
	return UnregisterMountIfOwner(mountPath, 0, 0)
}

func UnregisterMountIfOwner(mountPath string, pid, port int) error {
	mountsMu.Lock()
	defer mountsMu.Unlock()
	mounts, err := LoadMounts()
	if err != nil {
		return err
	}
	out := make([]MountRecord, 0, len(mounts))
	for _, m := range mounts {
		if m.MountPath != mountPath || (pid != 0 && (m.PID != pid || m.Port != port)) {
			out = append(out, m)
		}
	}
	return SaveMounts(out)
}
