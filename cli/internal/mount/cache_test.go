package mount

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
)

func TestChunkCachePutGetAndLRUEviction(t *testing.T) {
	dir := t.TempDir()
	cache, err := NewChunkCache(dir, 20)
	if err != nil {
		t.Fatalf("NewChunkCache: %v", err)
	}

	cache.Put("doc1", 1, 0, []byte("0123456789"))
	time.Sleep(15 * time.Millisecond)
	cache.Put("doc1", 1, 1, []byte("abcdefghij"))
	time.Sleep(15 * time.Millisecond)

	// Access chunk 0 to bump its recency, then insert chunk 2 (10 bytes -> total 30 > 20)
	got, ok := cache.Get("doc1", 1, 0)
	if !ok || !bytes.Equal(got, []byte("0123456789")) {
		t.Fatalf("expected chunk 0 hit, got ok=%v data=%q", ok, string(got))
	}
	time.Sleep(15 * time.Millisecond)
	cache.Put("doc1", 1, 2, []byte("ABCDEFGHIJ"))

	if _, ok := cache.Get("doc1", 1, 2); !ok {
		t.Fatalf("expected newest chunk 2 to be present")
	}
}

func TestChunkCacheContentAddressedSHA256(t *testing.T) {
	cache, err := NewChunkCache(t.TempDir(), 1024*1024)
	if err != nil {
		t.Fatalf("NewChunkCache: %v", err)
	}

	hash := "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	payload := []byte("content-addressed payload")

	// Store under docA rev 1 with sha256
	cache.PutByHash(hash, "docA", 1, 0, payload)

	// Different docID and different revision with identical sha256 must hit immediately
	got, ok := cache.GetByHash(strings.ToUpper(hash), "docB", 9, 0)
	if !ok || !bytes.Equal(got, payload) {
		t.Fatalf("expected sha256 cache hit across docIDs, got ok=%v data=%q", ok, string(got))
	}

	// Different chunk index must miss
	if _, ok := cache.GetByHash(hash, "docB", 9, 1); ok {
		t.Fatalf("expected cache miss for chunk index 1")
	}

	// Empty sha256 must fall back to docID + rev + chunkIdx and not collide across docIDs
	cache.PutByHash("", "docLegacyA", 1, 0, []byte("legacy"))
	if _, ok := cache.GetByHash("", "docLegacyB", 1, 0); ok {
		t.Fatalf("expected miss for different docID when sha256 is empty")
	}
	if legacy, ok := cache.GetByHash("", "docLegacyA", 1, 0); !ok || string(legacy) != "legacy" {
		t.Fatalf("expected fallback hit for docLegacyA, got ok=%v data=%q", ok, string(legacy))
	}
}

func TestOpenDriveFSSHA256CacheHitZeroNetwork(t *testing.T) {
	var contentFetches atomic.Int32
	payload := "shared identical file body"

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/files":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"drive_id": "drv_1",
				"complete": true,
				"files": []map[string]any{
					{
						"document_id": "doc_orig",
						"drive_id":    "drv_1",
						"path":        "orig.txt",
						"filename":    "orig.txt",
						"folder_id":   "root",
						"format":      "text/plain",
						"size_bytes":  len(payload),
						"revision":    1,
						"sha256":      "deadbeef00112233",
						"updated_at":  "2026-12-24T00:00:00Z",
					},
					{
						"document_id": "doc_copy",
						"drive_id":    "drv_1",
						"path":        "copy.txt",
						"filename":    "copy.txt",
						"folder_id":   "root",
						"format":      "text/plain",
						"size_bytes":  len(payload),
						"revision":    4,
						"sha256":      "deadbeef00112233",
						"updated_at":  "2026-12-24T00:00:00Z",
					},
				},
			})
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/content"):
			contentFetches.Add(1)
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte(payload))
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/events"):
			_, _ = w.Write([]byte(`{"events":[],"latest_seq":0}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer apiSrv.Close()

	cache, err := NewChunkCache(t.TempDir(), 1024*1024)
	if err != nil {
		t.Fatalf("NewChunkCache: %v", err)
	}
	odfs, err := NewOpenDriveFS(client.New(apiSrv.URL, "od_key", "default"), "default", false, cache)
	if err != nil {
		t.Fatalf("NewOpenDriveFS: %v", err)
	}
	defer odfs.Close()

	// First read downloads chunk from network
	f1, err := odfs.Open("orig.txt")
	if err != nil {
		t.Fatalf("Open(orig.txt): %v", err)
	}
	b1, err := io.ReadAll(f1)
	_ = f1.Close()
	if err != nil || string(b1) != payload {
		t.Fatalf("read orig.txt = (%q, %v), want %q", string(b1), err, payload)
	}
	if got := contentFetches.Load(); got != 1 {
		t.Fatalf("expected 1 content fetch after reading orig.txt, got %d", got)
	}

	// Reading copy.txt (different docID & revision, same sha256) must hit disk cache with ZERO network fetches
	f2, err := odfs.Open("copy.txt")
	if err != nil {
		t.Fatalf("Open(copy.txt): %v", err)
	}
	b2, err := io.ReadAll(f2)
	_ = f2.Close()
	if err != nil || string(b2) != payload {
		t.Fatalf("read copy.txt = (%q, %v), want %q", string(b2), err, payload)
	}
	if got := contentFetches.Load(); got != 1 {
		t.Fatalf("expected ZERO extra network downloads on sha256 hit (still 1), got %d", got)
	}
}

func TestOpenDriveFSDeltaSyncDeleteUpdateAndFallback(t *testing.T) {
	var listFilesCalls atomic.Int32
	var getFileCalls atomic.Int32

	var eventsToReturn []client.DriveEvent
	var latestSeq int64
	var failGetFileDoc string

	serverFiles := map[string]client.FileEntry{
		"doc_1": {
			DocumentID: "doc_1",
			DriveID:    "drv_1",
			Path:       "keep.txt",
			Filename:   "keep.txt",
			SizeBytes:  5,
			Revision:   1,
			SHA256:     "hash1",
			UpdatedAt:  "2026-12-24T00:00:00Z",
		},
		"doc_2": {
			DocumentID: "doc_2",
			DriveID:    "drv_1",
			Path:       "drop.txt",
			Filename:   "drop.txt",
			SizeBytes:  4,
			Revision:   1,
			SHA256:     "hash2",
			UpdatedAt:  "2026-12-24T00:00:00Z",
		},
	}

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/files":
			listFilesCalls.Add(1)
			list := make([]client.FileEntry, 0, len(serverFiles))
			for _, f := range serverFiles {
				list = append(list, f)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"drive_id": "drv_1",
				"files":    list,
				"complete": true,
			})
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/drives/default/files/"):
			docID := strings.TrimPrefix(r.URL.Path, "/v1/drives/default/files/")
			getFileCalls.Add(1)
			if docID == failGetFileDoc {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"boom"}`))
				return
			}
			f, ok := serverFiles[docID]
			if !ok {
				http.NotFound(w, r)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"file": f})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/events":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"events":     eventsToReturn,
				"latest_seq": latestSeq,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer apiSrv.Close()

	cache, err := NewChunkCache(t.TempDir(), 1024*1024)
	if err != nil {
		t.Fatalf("NewChunkCache: %v", err)
	}
	odfs, err := NewOpenDriveFS(client.New(apiSrv.URL, "od_key", "default"), "default", false, cache)
	if err != nil {
		t.Fatalf("NewOpenDriveFS: %v", err)
	}
	defer odfs.Close()

	if got := listFilesCalls.Load(); got != 1 {
		t.Fatalf("expected 1 initial ListFiles call, got %d", got)
	}

	// Mutate server state and emit targeted delta events: delete doc_2, update doc_1, create doc_3
	delete(serverFiles, "doc_2")
	serverFiles["doc_1"] = client.FileEntry{
		DocumentID: "doc_1",
		DriveID:    "drv_1",
		Path:       "keep.txt",
		Filename:   "keep.txt",
		SizeBytes:  12,
		Revision:   2,
		SHA256:     "hash1v2",
		UpdatedAt:  "2026-12-24T00:01:00Z",
	}
	serverFiles["doc_3"] = client.FileEntry{
		DocumentID: "doc_3",
		DriveID:    "drv_1",
		Path:       "nested/added.txt",
		Filename:   "added.txt",
		SizeBytes:  7,
		Revision:   1,
		SHA256:     "hash3",
		UpdatedAt:  "2026-12-24T00:01:00Z",
	}
	eventsToReturn = []client.DriveEvent{
		{Seq: 1, Type: "file.deleted", DocumentID: "doc_2", Path: "drop.txt"},
		{Seq: 2, Type: "file.updated", DocumentID: "doc_1", Path: "keep.txt", Revision: 2},
		{Seq: 3, Type: "file.created", DocumentID: "doc_3", Path: "nested/added.txt", Revision: 1},
	}
	latestSeq = 3

	if err := odfs.SyncEvents(context.Background()); err != nil {
		t.Fatalf("SyncEvents delta failed: %v", err)
	}

	// Must NOT have triggered a full Refresh (ListFiles still == 1)
	if got := listFilesCalls.Load(); got != 1 {
		t.Fatalf("expected delta sync without full Refresh (listFilesCalls=1), got %d", got)
	}
	if got := getFileCalls.Load(); got != 2 {
		t.Fatalf("expected 2 targeted GetFile calls (update + create), got %d", got)
	}
	if _, err := odfs.Stat("drop.txt"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected drop.txt to be removed in-memory, got err=%v", err)
	}
	infoKeep, err := odfs.Stat("keep.txt")
	if err != nil || infoKeep.Size() != 12 {
		t.Fatalf("expected keep.txt patched to size 12, got info=%v err=%v", infoKeep, err)
	}
	infoAdded, err := odfs.Stat("nested/added.txt")
	if err != nil || infoAdded.Size() != 7 {
		t.Fatalf("expected nested/added.txt created with size 7, got info=%v err=%v", infoAdded, err)
	}

	// Fallback 1: snapshot.restored triggers full Refresh
	eventsToReturn = []client.DriveEvent{
		{Seq: 4, Type: "snapshot.restored"},
	}
	latestSeq = 4
	if err := odfs.SyncEvents(context.Background()); err != nil {
		t.Fatalf("SyncEvents snapshot.restored failed: %v", err)
	}
	if got := listFilesCalls.Load(); got != 2 {
		t.Fatalf("expected snapshot.restored to trigger full Refresh (listFilesCalls=2), got %d", got)
	}

	// Fallback 2: >20 events in one batch triggers full Refresh
	many := make([]client.DriveEvent, 21)
	for i := range many {
		many[i] = client.DriveEvent{Seq: int64(5 + i), Type: "file.updated", DocumentID: "doc_1", Path: "keep.txt"}
	}
	eventsToReturn = many
	latestSeq = 25
	if err := odfs.SyncEvents(context.Background()); err != nil {
		t.Fatalf("SyncEvents >20 batch failed: %v", err)
	}
	if got := listFilesCalls.Load(); got != 3 {
		t.Fatalf("expected >20 events to trigger full Refresh (listFilesCalls=3), got %d", got)
	}

	// Fallback 3: targeted GetFile failure falls back to full Refresh
	failGetFileDoc = "doc_broken"
	eventsToReturn = []client.DriveEvent{
		{Seq: 26, Type: "file.updated", DocumentID: "doc_broken", Path: "broken.txt"},
	}
	latestSeq = 26
	if err := odfs.SyncEvents(context.Background()); err != nil {
		t.Fatalf("SyncEvents GetFile failure fallback failed: %v", err)
	}
	if got := listFilesCalls.Load(); got != 4 {
		t.Fatalf("expected failed GetFile to trigger full Refresh (listFilesCalls=4), got %d", got)
	}
}
