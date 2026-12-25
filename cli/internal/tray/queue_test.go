package tray

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
)

func TestOfflineQueuePersistenceAndReconnectFlush(t *testing.T) {
	tmpDir := t.TempDir()
	queuePath := filepath.Join(tmpDir, "offline-queue.json")

	q, err := NewOfflineQueue(queuePath)
	if err != nil {
		t.Fatalf("NewOfflineQueue failed: %v", err)
	}

	if q.Count() != 0 {
		t.Fatalf("expected empty queue, got %d", q.Count())
	}

	// Enqueue two writes with expected_revision while offline
	item1, err := q.Enqueue("default", "docs/spec.md", []byte("# Spec v2\nOffline edit"), 4, "network unreachable")
	if err != nil {
		t.Fatalf("Enqueue item1 failed: %v", err)
	}
	item2, err := q.Enqueue("eng", "notes/plan.txt", []byte("Step 1: ship"), 2, "dial tcp: connection refused")
	if err != nil {
		t.Fatalf("Enqueue item2 failed: %v", err)
	}
	if item1.ID == "" || item2.ID == "" || item1.ID == item2.ID {
		t.Fatalf("expected distinct non-empty IDs, got %q and %q", item1.ID, item2.ID)
	}

	// Re-open from disk to verify JSON persistence across restarts
	reopened, err := NewOfflineQueue(queuePath)
	if err != nil {
		t.Fatalf("reopen NewOfflineQueue failed: %v", err)
	}
	if reopened.Count() != 2 {
		t.Fatalf("expected 2 persisted writes, got %d", reopened.Count())
	}
	list := reopened.List()
	if list[0].Path != "docs/spec.md" || list[0].ExpectedRevision != 4 {
		t.Fatalf("unexpected first queued item: %+v", list[0])
	}
	if list[1].DriveID != "eng" || list[1].Path != "notes/plan.txt" || list[1].ExpectedRevision != 2 {
		t.Fatalf("unexpected second queued item: %+v", list[1])
	}

	// 1) Simulate offline failure (closed server -> connection refused)
	offlineSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	offlineURL := offlineSrv.URL
	offlineSrv.Close()

	offlineAPI := client.New(offlineURL, "od_test", "default")
	offlineRes, err := reopened.Flush(context.Background(), offlineAPI)
	if err != nil {
		t.Fatalf("Flush persistence error: %v", err)
	}
	if offlineRes.Succeeded != 0 || offlineRes.Failed != 2 || offlineRes.Remaining != 2 {
		t.Fatalf("expected 0 succeeded / 2 failed / 2 remaining while offline, got %+v", offlineRes)
	}
	if reopened.Count() != 2 {
		t.Fatalf("expected 2 items retained after network error, got %d", reopened.Count())
	}
	for _, it := range reopened.List() {
		if it.LastError == "" {
			t.Fatalf("expected LastError to be recorded on failed item %s", it.Path)
		}
	}

	// 2) Simulate server reconnect (first attempt returns 503 for 2nd file, then succeeds on next flush)
	type capturedWrite struct {
		DriveID          string
		Path             string
		ExpectedRevQuery string
		ExpectedRevHdr   string
		Body             string
	}
	var mu sync.Mutex
	var captured []capturedWrite
	var failSecondOnce atomic.Bool
	failSecondOnce.Store(true)

	onlineSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/workspace" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"workspace":{"id":"ws_1"}}`))
			return
		}
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/files") {
			filePath := r.URL.Query().Get("path")
			if filePath == "notes/plan.txt" && failSecondOnce.Swap(false) {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"unavailable","message":"temporary outage"}`))
				return
			}
			bodyBytes, _ := io.ReadAll(r.Body)
			parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
			driveID := ""
			if len(parts) >= 3 {
				driveID = parts[2]
			}
			mu.Lock()
			captured = append(captured, capturedWrite{
				DriveID:          driveID,
				Path:             filePath,
				ExpectedRevQuery: r.URL.Query().Get("expected_revision"),
				ExpectedRevHdr:   r.Header.Get("X-Expected-Revision"),
				Body:             string(bodyBytes),
			})
			mu.Unlock()

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"file": map[string]any{
					"document_id": "doc_1",
					"drive_id":    driveID,
					"path":        filePath,
					"revision":    5,
				},
				"merged": true,
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer onlineSrv.Close()

	onlineAPI := client.New(onlineSrv.URL, "od_test", "default")

	// Partial flush: item1 succeeds, item2 gets 503 and stays queued
	partialRes, err := reopened.Flush(context.Background(), onlineAPI)
	if err != nil {
		t.Fatalf("partial Flush failed: %v", err)
	}
	if partialRes.Succeeded != 1 || partialRes.Failed != 1 || partialRes.Remaining != 1 {
		t.Fatalf("expected 1 succeeded / 1 failed / 1 remaining, got %+v", partialRes)
	}

	// Second flush: remaining item2 now succeeds
	finalRes, err := reopened.Flush(context.Background(), onlineAPI)
	if err != nil {
		t.Fatalf("final Flush failed: %v", err)
	}
	if finalRes.Succeeded != 1 || finalRes.Failed != 0 || finalRes.Remaining != 0 {
		t.Fatalf("expected 1 succeeded / 0 failed / 0 remaining, got %+v", finalRes)
	}
	if reopened.Count() != 0 {
		t.Fatalf("expected empty queue after full flush, got %d", reopened.Count())
	}

	// Verify persisted file is also empty
	reopenedAgain, err := NewOfflineQueue(queuePath)
	if err != nil {
		t.Fatalf("reopen after flush failed: %v", err)
	}
	if reopenedAgain.Count() != 0 {
		t.Fatalf("expected 0 items persisted after flush, got %d", reopenedAgain.Count())
	}

	// Verify exact replayed payloads & expected_revision headers/query params
	mu.Lock()
	defer mu.Unlock()
	if len(captured) != 2 {
		t.Fatalf("expected 2 replayed writes, got %d", len(captured))
	}
	if captured[0].DriveID != "default" || captured[0].Path != "docs/spec.md" ||
		captured[0].ExpectedRevQuery != "4" || captured[0].ExpectedRevHdr != "4" ||
		captured[0].Body != "# Spec v2\nOffline edit" {
		t.Fatalf("unexpected first replayed write: %+v", captured[0])
	}
	if captured[1].DriveID != "eng" || captured[1].Path != "notes/plan.txt" ||
		captured[1].ExpectedRevQuery != "2" || captured[1].ExpectedRevHdr != "2" ||
		captured[1].Body != "Step 1: ship" {
		t.Fatalf("unexpected second replayed write: %+v", captured[1])
	}
}

func TestCompanionServerEndpointsAndFlush(t *testing.T) {
	tmpDir := t.TempDir()
	q, err := NewOfflineQueue(filepath.Join(tmpDir, "queue.json"))
	if err != nil {
		t.Fatalf("NewOfflineQueue: %v", err)
	}
	if _, err := q.Enqueue("default", "readme.md", []byte("hello"), 1, "offline"); err != nil {
		t.Fatalf("Enqueue: %v", err)
	}

	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/v1/workspace":
			_, _ = w.Write([]byte(`{"workspace":{"id":"ws_1"}}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/files"):
			_, _ = w.Write([]byte(`{"file":{"document_id":"doc_1","path":"readme.md","revision":2}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer backend.Close()

	api := client.New(backend.URL, "od_key", "default")
	srv := NewCompanionServer(api, q, CompanionOptions{
		DriveID:   "default",
		MountPath: filepath.Join(tmpDir, "OpenDrive"),
	})
	handler := srv.Handler()

	// GET / serves HTML dashboard
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, loopReq(httptest.NewRequest(http.MethodGet, "/", nil)))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "OpenDrive Companion") {
		t.Fatalf("unexpected dashboard response (%d): %s", rec.Code, rec.Body.String())
	}

	// POST /api/flush checks connectivity and drains the queue
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, loopReq(httptest.NewRequest(http.MethodPost, "/api/flush", nil)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 from /api/flush, got %d", rec.Code)
	}
	var flushResp struct {
		Online      bool            `json:"online"`
		FlushResult FlushResult     `json:"flush_result"`
		Status      CompanionStatus `json:"status"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &flushResp); err != nil {
		t.Fatalf("unmarshal /api/flush: %v", err)
	}
	if !flushResp.Online || flushResp.FlushResult.Succeeded != 1 || flushResp.Status.QueuedCount != 0 {
		t.Fatalf("unexpected /api/flush payload: %+v", flushResp)
	}
}

func TestInstallAutostartPerOS(t *testing.T) {
	tmpDir := t.TempDir()
	home := filepath.Join(tmpDir, "home")
	appData := filepath.Join(tmpDir, "appdata")

	// macOS LaunchAgent plist
	macPath, err := installAutostartForOS("darwin", home, appData, "/usr/local/bin/opendrive", "team", "/Users/dev/OpenDrive/team")
	if err != nil {
		t.Fatalf("darwin installAutostart: %v", err)
	}
	if !strings.HasSuffix(macPath, filepath.Join("Library", "LaunchAgents", "dev.opendrive.companion.plist")) {
		t.Fatalf("unexpected darwin autostart path: %s", macPath)
	}
	macBytes, err := os.ReadFile(macPath)
	if err != nil {
		t.Fatalf("read plist: %v", err)
	}
	if !strings.Contains(string(macBytes), "dev.opendrive.companion") || !strings.Contains(string(macBytes), "/usr/local/bin/opendrive") {
		t.Fatalf("unexpected plist contents: %s", string(macBytes))
	}

	// Windows Startup .bat
	winPath, err := installAutostartForOS("windows", home, appData, `C:\Program Files\OpenDrive\opendrive.exe`, "default", "O:")
	if err != nil {
		t.Fatalf("windows installAutostart: %v", err)
	}
	if !strings.HasSuffix(winPath, "OpenDrive-AutoMount.bat") {
		t.Fatalf("unexpected windows autostart path: %s", winPath)
	}
	winBytes, err := os.ReadFile(winPath)
	if err != nil {
		t.Fatalf("read bat: %v", err)
	}
	if !strings.Contains(string(winBytes), "opendrive.exe") || !strings.Contains(string(winBytes), "O:") {
		t.Fatalf("unexpected bat contents: %s", string(winBytes))
	}

	// Linux XDG autostart .desktop
	linuxPath, err := installAutostartForOS("linux", home, appData, "/usr/bin/opendrive", "default", "/home/dev/OpenDrive/default")
	if err != nil {
		t.Fatalf("linux installAutostart: %v", err)
	}
	if !strings.HasSuffix(linuxPath, filepath.Join(".config", "autostart", "opendrive.desktop")) {
		t.Fatalf("unexpected linux autostart path: %s", linuxPath)
	}
	linuxBytes, err := os.ReadFile(linuxPath)
	if err != nil {
		t.Fatalf("read desktop: %v", err)
	}
	if !strings.Contains(string(linuxBytes), "[Desktop Entry]") || !strings.Contains(string(linuxBytes), "/usr/bin/opendrive") {
		t.Fatalf("unexpected desktop contents: %s", string(linuxBytes))
	}
}

// loopReq sets a loopback Host; httptest.NewRequest defaults to example.com,
// which the loopguard rebinding check rejects.
func loopReq(r *http.Request) *http.Request {
	r.Host = "127.0.0.1"
	return r
}

func TestCompanionRejectsCrossSiteAndRebinding(t *testing.T) {
	// The guard rejects before any handler runs, so no API or queue is needed.
	srv := NewCompanionServer(nil, nil, CompanionOptions{})
	h := srv.Handler()

	csrf := loopReq(httptest.NewRequest(http.MethodPost, "/api/autostart", nil))
	csrf.Header.Set("Origin", "https://evil.example")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, csrf)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cross-site autostart POST: code=%d, want 403", rec.Code)
	}

	rebind := httptest.NewRequest(http.MethodGet, "/api/status", nil)
	rebind.Host = "evil.example:47890"
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, rebind)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("rebinding status GET: code=%d, want 403", rec.Code)
	}
}
