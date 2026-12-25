package mount

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
)

// fakeDrive is a minimal OpenDrive API with one file whose revision a
// "teammate" can bump, and real expected_revision checking on writes.
type fakeDrive struct {
	mu          sync.Mutex
	rev         int
	pendingEvt  bool
	uploads     []int // expected_revision of each POST (0 = omitted)
	failNext    int   // respond 503 to this many POSTs
	conflicts   int
	acceptedRev int
}

func (d *fakeDrive) entry() map[string]any {
	return map[string]any{
		"document_id": "doc_1", "drive_id": "drv_1", "path": "notes.txt", "filename": "notes.txt",
		"size_bytes": 0, "revision": d.rev, "sha256": "s" + strconv.Itoa(d.rev),
		"updated_at": time.Now().UTC().Format(time.RFC3339),
	}
}

func (d *fakeDrive) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		d.mu.Lock()
		defer d.mu.Unlock()
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/files":
			_ = json.NewEncoder(w).Encode(map[string]any{"files": []any{d.entry()}, "complete": true})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/events":
			evts := []any{}
			if d.pendingEvt {
				d.pendingEvt = false
				evts = append(evts, map[string]any{"seq": d.rev, "type": "file.updated", "document_id": "doc_1", "path": "notes.txt", "revision": d.rev})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"events": evts, "latest_seq": d.rev})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/files/doc_1":
			_ = json.NewEncoder(w).Encode(map[string]any{"file": d.entry()})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/files":
			_, _ = io.ReadAll(r.Body)
			exp, _ := strconv.Atoi(r.URL.Query().Get("expected_revision"))
			d.uploads = append(d.uploads, exp)
			if d.failNext > 0 {
				d.failNext--
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"unavailable"}`))
				return
			}
			if exp != 0 && exp != d.rev {
				// Real server: incoming bytes saved as a conflict copy, 409 returned.
				d.conflicts++
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": "stale_version", "current_revision": d.rev, "expected_revision": exp,
					"conflict_path": "notes.conflict-r" + strconv.Itoa(d.rev) + ".txt",
				})
				return
			}
			d.rev++
			d.acceptedRev = d.rev
			_ = json.NewEncoder(w).Encode(map[string]any{"file": d.entry()})
		default:
			http.NotFound(w, r)
		}
	})
}

func newTestFS(t *testing.T, d *fakeDrive) *OpenDriveFS {
	t.Helper()
	srv := httptest.NewServer(d.handler())
	t.Cleanup(srv.Close)
	cache, err := NewChunkCache(t.TempDir(), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	fs, err := NewOpenDriveFS(client.New(srv.URL, "od_key_test", "default"), "default", false, cache)
	if err != nil {
		t.Fatal(err)
	}
	fs.flushDelay = time.Hour // tests drive flushing explicitly
	t.Cleanup(fs.Close)
	return fs
}

func writeLocal(t *testing.T, fs *OpenDriveFS, data string) {
	t.Helper()
	f, err := fs.OpenFile("notes.txt", os.O_RDWR|os.O_TRUNC, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write([]byte(data)); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

// A teammate's edit that lands while local writes are still buffered must not
// be silently overwritten: the flush has to carry the revision the local
// edit was based on so the server can merge or save a conflict copy.
func TestFlushKeepsOriginalBaseRevisionAfterRemoteEdit(t *testing.T) {
	d := &fakeDrive{rev: 1}
	fs := newTestFS(t, d)

	writeLocal(t, fs, "my local edit")

	d.mu.Lock()
	d.rev = 2 // teammate saves
	d.pendingEvt = true
	d.mu.Unlock()
	if err := fs.SyncEvents(context.Background()); err != nil {
		t.Fatal(err)
	}

	if err := fs.FlushAll(context.Background()); err != nil {
		t.Fatalf("FlushAll after conflict should resolve cleanly, got %v", err)
	}

	d.mu.Lock()
	defer d.mu.Unlock()
	if len(d.uploads) != 1 || d.uploads[0] != 1 {
		t.Fatalf("expected one upload based on rev 1, got expected_revisions=%v", d.uploads)
	}
	if d.conflicts != 1 || d.acceptedRev != 0 {
		t.Fatalf("teammate edit must not be overwritten: conflicts=%d acceptedRev=%d", d.conflicts, d.acceptedRev)
	}
}

// After a 409 the server already holds the local bytes in a conflict copy, so
// the mount must not keep re-uploading (each retry would mint another copy).
func TestConflictIsNotReuploaded(t *testing.T) {
	d := &fakeDrive{rev: 1}
	fs := newTestFS(t, d)
	writeLocal(t, fs, "edit")
	d.mu.Lock()
	d.rev = 2
	d.mu.Unlock()

	_ = fs.FlushAll(context.Background())
	_ = fs.FlushAll(context.Background())

	d.mu.Lock()
	n := len(d.uploads)
	d.mu.Unlock()
	if n != 1 {
		t.Fatalf("expected exactly 1 upload after conflict, got %d", n)
	}
	if fs.getDirtyEntry("notes.txt") != nil {
		t.Fatalf("dirty entry should be cleared after the server saved a conflict copy")
	}

	// A later edit is based on the current server revision and succeeds.
	writeLocal(t, fs, "edit 2")
	if err := fs.FlushAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.acceptedRev != 3 || d.uploads[len(d.uploads)-1] != 2 {
		t.Fatalf("follow-up edit: acceptedRev=%d uploads=%v", d.acceptedRev, d.uploads)
	}
}

// A transient failure (5xx / network) must be retried in the background
// instead of leaving the edit only in RAM until the next write or unmount.
func TestTransientFlushFailureIsRetried(t *testing.T) {
	d := &fakeDrive{rev: 1, failNext: 1}
	fs := newTestFS(t, d)
	fs.flushDelay = 20 * time.Millisecond
	writeLocal(t, fs, "survives a blip")

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		d.mu.Lock()
		ok := d.acceptedRev == 2
		d.mu.Unlock()
		if ok {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	t.Fatalf("edit was never retried: uploads=%v acceptedRev=%d", d.uploads, d.acceptedRev)
}
