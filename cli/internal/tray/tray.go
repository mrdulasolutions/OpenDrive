package tray

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"github.com/mrdulasolutions/OpenDrive/cli/internal/loopguard"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
	"github.com/mrdulasolutions/OpenDrive/cli/internal/config"
)

const DefaultCompanionPort = 47890

// CompanionOptions configures the local menu-bar / system-tray companion server.
type CompanionOptions struct {
	DriveID       string
	MountPath     string
	Port          int
	OpenDashboard bool
	SyncInterval  time.Duration
}

// CompanionStatus is returned by GET /api/status for the companion dashboard.
type CompanionStatus struct {
	Online             bool                 `json:"online"`
	DriveID            string               `json:"drive_id"`
	MountPath          string               `json:"mount_path"`
	WebConsoleURL      string               `json:"web_console_url"`
	QueuedCount        int                  `json:"queued_count"`
	QueuedWrites       []QueuedWrite        `json:"queued_writes"`
	ActiveMounts       []config.MountRecord `json:"active_mounts"`
	AutostartInstalled bool                 `json:"autostart_installed"`
	AutostartPath      string               `json:"autostart_path"`
	OS                 string               `json:"os"`
	LastCheck          *time.Time           `json:"last_check,omitempty"`
	LastSync           *time.Time           `json:"last_sync,omitempty"`
	LastError          string               `json:"last_error,omitempty"`
}

// CompanionServer serves a local loopback status & control popover UI and runs
// a background connectivity + offline-queue flush loop.
type CompanionServer struct {
	api   *client.Client
	queue *OfflineQueue
	opts  CompanionOptions

	mu        sync.RWMutex
	online    bool
	lastCheck *time.Time
	lastSync  *time.Time
	lastError string
}

// NewCompanionServer creates a new CompanionServer instance.
func NewCompanionServer(api *client.Client, queue *OfflineQueue, opts CompanionOptions) *CompanionServer {
	if opts.DriveID == "" {
		if api != nil && api.DefaultDrive != "" {
			opts.DriveID = api.DefaultDrive
		} else {
			opts.DriveID = "default"
		}
	}
	if opts.Port <= 0 {
		opts.Port = DefaultCompanionPort
	}
	if opts.SyncInterval <= 0 {
		opts.SyncInterval = 5 * time.Second
	}
	if opts.MountPath == "" {
		opts.MountPath = DefaultMountPath(opts.DriveID)
	}
	return &CompanionServer{
		api:   api,
		queue: queue,
		opts:  opts,
	}
}

// DefaultMountPath resolves the conventional OS mount path for a drive slug.
func DefaultMountPath(driveSlug string) string {
	if driveSlug == "" {
		driveSlug = "default"
	}
	if runtime.GOOS == "windows" {
		return "O:"
	}
	base, err := config.DefaultMountBaseDir()
	if err != nil {
		return filepath.Join(".", "OpenDrive", driveSlug)
	}
	return filepath.Join(base, driveSlug)
}

// CheckAndFlush probes connectivity to the OpenDrive server and flushes any queued writes when online.
func (s *CompanionServer) CheckAndFlush(ctx context.Context) (bool, FlushResult) {
	now := time.Now().UTC()
	checkCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()

	var online bool
	var checkErr string
	if s.api != nil {
		if _, err := s.api.Workspace(checkCtx); err != nil {
			online = false
			checkErr = err.Error()
		} else {
			online = true
		}
	}

	var flushRes FlushResult
	var syncedAt *time.Time
	if online && s.queue != nil && s.queue.Count() > 0 {
		flushCtx, flushCancel := context.WithTimeout(ctx, 30*time.Second)
		res, err := s.queue.Flush(flushCtx, s.api)
		flushCancel()
		flushRes = res
		if err != nil {
			checkErr = err.Error()
		}
		if res.Succeeded > 0 {
			t := time.Now().UTC()
			syncedAt = &t
		}
	} else if s.queue != nil {
		flushRes.Remaining = s.queue.Count()
	}

	s.mu.Lock()
	s.online = online
	s.lastCheck = &now
	s.lastError = checkErr
	if syncedAt != nil {
		s.lastSync = syncedAt
	}
	s.mu.Unlock()

	return online, flushRes
}

// Status builds a point-in-time snapshot of companion state.
func (s *CompanionServer) Status() CompanionStatus {
	s.mu.RLock()
	online := s.online
	lastCheck := s.lastCheck
	lastSync := s.lastSync
	lastErr := s.lastError
	s.mu.RUnlock()

	var queued []QueuedWrite
	if s.queue != nil {
		queued = s.queue.List()
	} else {
		queued = []QueuedWrite{}
	}

	mounts, _ := config.LoadMounts()
	if mounts == nil {
		mounts = []config.MountRecord{}
	}

	autoInstalled, autoPath := AutostartStatus()

	webURL := ""
	if s.api != nil {
		webURL = s.api.BaseURL
	}

	return CompanionStatus{
		Online:             online,
		DriveID:            s.opts.DriveID,
		MountPath:          s.opts.MountPath,
		WebConsoleURL:      webURL,
		QueuedCount:        len(queued),
		QueuedWrites:       queued,
		ActiveMounts:       mounts,
		AutostartInstalled: autoInstalled,
		AutostartPath:      autoPath,
		OS:                 runtime.GOOS,
		LastCheck:          lastCheck,
		LastSync:           lastSync,
		LastError:          lastErr,
	}
}

// Handler returns the HTTP handler for the companion popover and control API.
func (s *CompanionServer) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleDashboard)
	mux.HandleFunc("/api/status", s.handleStatus)
	mux.HandleFunc("/api/flush", s.handleFlush)
	mux.HandleFunc("/api/open", s.handleOpen)
	mux.HandleFunc("/api/autostart", s.handleAutostart)
	// Fixed well-known port: block DNS rebinding and cross-site POSTs.
	return loopguard.Wrap(mux)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *CompanionServer) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, s.Status())
}

func (s *CompanionServer) handleFlush(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	online, res := s.CheckAndFlush(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"online":       online,
		"flush_result": res,
		"status":       s.Status(),
	})
}

func (s *CompanionServer) handleOpen(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	target := s.opts.MountPath
	if err := OpenInFileManager(target); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"ok":    false,
			"path":  target,
			"error": err.Error(),
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":   true,
		"path": target,
	})
}

func (s *CompanionServer) handleAutostart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	exe, err := os.Executable()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	p, err := InstallAutostart(exe, s.opts.DriveID, s.opts.MountPath)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"path":   p,
		"status": s.Status(),
	})
}

func (s *CompanionServer) handleDashboard(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write([]byte(companionHTML))
}

// Run starts the loopback companion HTTP server and background 5s sync loop until
// ctx is canceled or SIGINT/SIGTERM is received.
func (s *CompanionServer) Run(ctx context.Context) error {
	listenAddr := fmt.Sprintf("127.0.0.1:%d", s.opts.Port)
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return fmt.Errorf("failed to listen on %s: %w", listenAddr, err)
	}
	defer ln.Close()

	actualPort := ln.Addr().(*net.TCPAddr).Port
	dashboardURL := fmt.Sprintf("http://127.0.0.1:%d/", actualPort)

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	// Initial check + periodic 5s sync / offline-queue flush loop
	s.CheckAndFlush(runCtx)
	go func() {
		ticker := time.NewTicker(s.opts.SyncInterval)
		defer ticker.Stop()
		for {
			select {
			case <-runCtx.Done():
				return
			case <-ticker.C:
				s.CheckAndFlush(runCtx)
			}
		}
	}()

	srv := &http.Server{
		Handler:           s.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		if serveErr := srv.Serve(ln); serveErr != nil && serveErr != http.ErrServerClosed {
			errCh <- serveErr
		}
	}()

	fmt.Printf("OpenDrive Companion running at %s (drive=%s, mount=%s, sync=%s)\n",
		dashboardURL, s.opts.DriveID, s.opts.MountPath, s.opts.SyncInterval)
	if s.opts.OpenDashboard {
		_ = OpenURL(dashboardURL)
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	select {
	case <-runCtx.Done():
	case <-sigCh:
		cancel()
	case serveErr := <-errCh:
		return serveErr
	}

	shutCtx, shutCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer shutCancel()
	return srv.Shutdown(shutCtx)
}

// OpenInFileManager opens a local mount directory in Finder, File Explorer, or xdg-open.
func OpenInFileManager(path string) error {
	if path == "" {
		return fmt.Errorf("mount path is empty")
	}
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", path).Start()
	case "windows":
		target := strings.TrimRight(path, `\/`)
		if len(target) == 2 && target[1] == ':' {
			target += `\`
		}
		return exec.Command("explorer", target).Start()
	default:
		return exec.Command("xdg-open", path).Start()
	}
}

// OpenURL launches a URL in the default desktop browser.
func OpenURL(targetURL string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", targetURL).Start()
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", targetURL).Start()
	default:
		return exec.Command("xdg-open", targetURL).Start()
	}
}

// AutostartStatus reports whether the OS autostart entry exists and its path.
func AutostartStatus() (bool, string) {
	home, _ := os.UserHomeDir()
	appData := os.Getenv("APPDATA")
	p := autostartFilePath(runtime.GOOS, home, appData)
	if p == "" {
		return false, ""
	}
	_, err := os.Stat(p)
	return err == nil, p
}

func autostartFilePath(goos, homeDir, appDataDir string) string {
	switch goos {
	case "darwin":
		if homeDir == "" {
			return ""
		}
		return filepath.Join(homeDir, "Library", "LaunchAgents", "dev.opendrive.companion.plist")
	case "windows":
		if appDataDir == "" && homeDir != "" {
			appDataDir = filepath.Join(homeDir, "AppData", "Roaming")
		}
		if appDataDir == "" {
			return ""
		}
		return filepath.Join(appDataDir, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "OpenDrive-AutoMount.bat")
	default:
		if homeDir == "" {
			return ""
		}
		return filepath.Join(homeDir, ".config", "autostart", "opendrive.desktop")
	}
}

// InstallAutostart writes the OS-native login autostart manifest so OpenDrive
// automatically launches the tray companion & mount on login.
func InstallAutostart(binaryPath, driveSlug, mountPath string) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return installAutostartForOS(runtime.GOOS, home, os.Getenv("APPDATA"), binaryPath, driveSlug, mountPath)
}

func xmlEscape(s string) string {
	var buf strings.Builder
	_ = xml.EscapeText(&buf, []byte(s))
	return buf.String()
}

func installAutostartForOS(goos, homeDir, appDataDir, binaryPath, driveSlug, mountPath string) (string, error) {
	if binaryPath == "" {
		return "", fmt.Errorf("binary path is required")
	}
	if driveSlug == "" {
		driveSlug = "default"
	}
	if mountPath == "" {
		if goos == "windows" {
			mountPath = "O:"
		} else {
			mountPath = filepath.Join(homeDir, "OpenDrive", driveSlug)
		}
	}

	target := autostartFilePath(goos, homeDir, appDataDir)
	if target == "" {
		return "", fmt.Errorf("unable to resolve autostart path for %s", goos)
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return "", err
	}

	var content string
	switch goos {
	case "darwin":
		logPath := filepath.Join(homeDir, "Library", "Logs", "opendrive-companion.log")
		content = fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.opendrive.companion</string>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>tray</string>
    <string>--drive</string>
    <string>%s</string>
    <string>--at</string>
    <string>%s</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>%s</string>
  <key>StandardErrorPath</key>
  <string>%s</string>
</dict>
</plist>
`, xmlEscape(binaryPath), xmlEscape(driveSlug), xmlEscape(mountPath), xmlEscape(logPath), xmlEscape(logPath))
	case "windows":
		content = fmt.Sprintf("@echo off\r\nstart \"\" /B \"%s\" tray --drive \"%s\" --at \"%s\"\r\n",
			binaryPath, driveSlug, mountPath)
	default:
		content = fmt.Sprintf(`[Desktop Entry]
Type=Application
Version=1.0
Name=OpenDrive Companion
Comment=Auto-mount OpenDrive and sync offline writes
Exec="%s" tray --drive "%s" --at "%s"
Terminal=false
X-GNOME-Autostart-enabled=true
`, binaryPath, driveSlug, mountPath)
	}

	if err := os.WriteFile(target, []byte(content), 0o644); err != nil {
		return "", err
	}
	return target, nil
}

const companionHTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>OpenDrive Companion</title>
<style>
  :root {
    --bg: #0b0e14;
    --card: #121824;
    --border: #1f2a3d;
    --text: #e6edf7;
    --muted: #8b9bb4;
    --ok: #22c55e;
    --warn: #f59e0b;
    --err: #ef4444;
    --accent: #3b82f6;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 20px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--text);
    display: flex;
    justify-content: center;
  }
  .panel {
    width: 100%;
    max-width: 440px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 18px;
    box-shadow: 0 12px 36px rgba(0, 0, 0, 0.45);
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 14px;
  }
  .title { font-size: 16px; font-weight: 700; letter-spacing: -0.01em; }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    border: 1px solid var(--border);
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
  .dot.online { background: var(--ok); box-shadow: 0 0 8px var(--ok); }
  .dot.offline { background: var(--err); box-shadow: 0 0 8px var(--err); }
  .section {
    border-top: 1px solid var(--border);
    padding: 12px 0;
  }
  .row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    margin: 6px 0;
  }
  .label { color: var(--muted); }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    word-break: break-all;
    text-align: right;
  }
  .actions {
    display: grid;
    grid-template-columns: 1fr;
    gap: 8px;
    margin-top: 12px;
  }
  button, a.btn {
    width: 100%;
    padding: 9px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: #1a2335;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    text-align: center;
    text-decoration: none;
    cursor: pointer;
    transition: background 0.15s ease;
  }
  button:hover, a.btn:hover { background: #23304a; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.primary:hover { background: #2563eb; }
  .queue-list {
    margin: 8px 0 0;
    padding: 0;
    list-style: none;
    max-height: 150px;
    overflow-y: auto;
  }
  .queue-item {
    padding: 6px 8px;
    margin-bottom: 6px;
    border-radius: 6px;
    background: #0e1420;
    border: 1px solid var(--border);
    font-size: 12px;
  }
  .err-text { color: var(--warn); font-size: 11px; margin-top: 3px; word-break: break-word; }
  .toast { font-size: 12px; color: var(--muted); min-height: 16px; margin-top: 8px; text-align: center; }
</style>
</head>
<body>
<div class="panel">
  <div class="header">
    <div class="title">OpenDrive Companion</div>
    <div class="pill" id="conn-pill">
      <span class="dot offline" id="conn-dot"></span>
      <span id="conn-text">Checking...</span>
    </div>
  </div>

  <div class="section">
    <div class="row"><span class="label">Drive</span><span class="mono" id="drive-id">-</span></div>
    <div class="row"><span class="label">Mount Path</span><span class="mono" id="mount-path">-</span></div>
    <div class="row"><span class="label">Offline Queue</span><span class="mono" id="queue-count">0 queued</span></div>
    <div class="row"><span class="label">Auto-Mount on Login</span><span class="mono" id="autostart-status">-</span></div>
    <div class="row"><span class="label">Last Sync</span><span class="mono" id="last-sync">Never</span></div>
    <div id="last-error" class="err-text"></div>
  </div>

  <div class="actions">
    <button class="primary" id="btn-flush">Sync &amp; Flush Offline Queue Now</button>
    <button id="btn-open">Open in Finder / Explorer</button>
    <a class="btn" id="btn-console" href="#" target="_blank" rel="noopener noreferrer">Open Web Console</a>
    <button id="btn-autostart" style="display:none">Enable Auto-Mount on Login</button>
  </div>

  <div class="section" id="queue-section" style="display:none">
    <div class="label" style="font-size:12px;font-weight:600">Queued Offline Writes</div>
    <ul class="queue-list" id="queue-list"></ul>
  </div>

  <div class="toast" id="toast"></div>
</div>
<script>
async function fetchStatus() {
  try {
    const res = await fetch('/api/status');
    const st = await res.json();
    render(st);
  } catch (e) {
    document.getElementById('conn-text').textContent = 'Companion Disconnected';
  }
}

function render(st) {
  const dot = document.getElementById('conn-dot');
  const txt = document.getElementById('conn-text');
  dot.className = 'dot ' + (st.online ? 'online' : 'offline');
  txt.textContent = st.online
    ? 'Online' + (st.queued_count > 0 ? ' (' + st.queued_count + ' queued)' : '')
    : 'Offline (' + st.queued_count + ' queued)';

  document.getElementById('drive-id').textContent = st.drive_id || 'default';
  document.getElementById('mount-path').textContent = st.mount_path || '-';
  document.getElementById('queue-count').textContent = st.queued_count + ' queued';
  document.getElementById('autostart-status').textContent = st.autostart_installed ? 'Enabled' : 'Not Installed';
  document.getElementById('btn-autostart').style.display = st.autostart_installed ? 'none' : 'block';
  document.getElementById('last-sync').textContent = st.last_sync ? new Date(st.last_sync).toLocaleTimeString() : 'Up to date';
  document.getElementById('last-error').textContent = st.last_error ? ('Last error: ' + st.last_error) : '';

  const openBtn = document.getElementById('btn-open');
  openBtn.textContent = st.os === 'windows' ? 'Open in File Explorer' : (st.os === 'darwin' ? 'Open in Finder' : 'Open Mount Folder');

  const consoleLink = document.getElementById('btn-console');
  consoleLink.href = st.web_console_url || 'http://127.0.0.1:8787';

  const qSec = document.getElementById('queue-section');
  const qList = document.getElementById('queue-list');
  qList.innerHTML = '';
  if (st.queued_writes && st.queued_writes.length > 0) {
    qSec.style.display = 'block';
    for (const item of st.queued_writes) {
      const li = document.createElement('li');
      li.className = 'queue-item';
      const title = document.createElement('div');
      title.className = 'mono';
      title.style.textAlign = 'left';
      title.textContent = item.path + (item.expected_revision ? ' (base r' + item.expected_revision + ')' : '');
      li.appendChild(title);
      if (item.last_error) {
        const err = document.createElement('div');
        err.className = 'err-text';
        err.textContent = item.last_error;
        li.appendChild(err);
      }
      qList.appendChild(li);
    }
  } else {
    qSec.style.display = 'none';
  }
}

function setToast(msg) {
  document.getElementById('toast').textContent = msg;
}

document.getElementById('btn-flush').addEventListener('click', async () => {
  setToast('Syncing & flushing offline queue...');
  try {
    const res = await fetch('/api/flush', { method: 'POST' });
    const data = await res.json();
    if (data.status) render(data.status);
    const fr = data.flush_result || {};
    setToast(data.online ? ('Synced: ' + (fr.succeeded || 0) + ' flushed, ' + (fr.remaining || 0) + ' remaining') : 'Still offline; writes kept safely queued');
  } catch (e) {
    setToast('Flush request failed: ' + e);
  }
});

document.getElementById('btn-open').addEventListener('click', async () => {
  const res = await fetch('/api/open', { method: 'POST' });
  const data = await res.json();
  setToast(data.ok ? ('Opened ' + data.path) : ('Open failed: ' + (data.error || 'unknown')));
});

document.getElementById('btn-autostart').addEventListener('click', async () => {
  const res = await fetch('/api/autostart', { method: 'POST' });
  const data = await res.json();
  if (data.status) render(data.status);
  setToast(data.ok ? ('Auto-mount installed: ' + data.path) : ('Failed: ' + (data.error || 'unknown')));
});

fetchStatus();
setInterval(fetchStatus, 3000);
</script>
</body>
</html>
`
