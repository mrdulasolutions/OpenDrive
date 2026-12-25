package mount

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
)

func TestWebDAVOptionsAndPropfind(t *testing.T) {
	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/files"):
			_, _ = w.Write([]byte(`{"drive_id":"drv_1","files":[{"document_id":"doc_1","drive_id":"drv_1","path":"hello.txt","filename":"hello.txt","folder_id":"root","format":"text/plain","is_binary":false,"size_bytes":5,"revision":1,"sha256":"abc","updated_at":"2026-12-23T00:00:00Z"}],"complete":true}`))
		case strings.HasSuffix(r.URL.Path, "/content"):
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte("hello"))
		case strings.HasSuffix(r.URL.Path, "/events"):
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
	odfs, err := NewOpenDriveFS(client.New(apiSrv.URL, "od_key_test", "default"), "default", false, cache)
	if err != nil {
		t.Fatalf("NewOpenDriveFS: %v", err)
	}
	defer odfs.Close()

	handler := NewWebDAVHandler(odfs)

	// 1. OPTIONS must advertise DAV class 1, 2 (required by Windows WebClient)
	req := loopReq(httptest.NewRequest("OPTIONS", "/", nil))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("OPTIONS status=%d, want 200", rec.Code)
	}
	if !strings.Contains(rec.Header().Get("DAV"), "2") {
		t.Fatalf("expected DAV class 2 header for Windows locking, got %q", rec.Header().Get("DAV"))
	}

	// 2. PROPFIND depth 1 must list hello.txt
	pfReq := loopReq(httptest.NewRequest("PROPFIND", "/", nil))
	pfReq.Header.Set("Depth", "1")
	pfRec := httptest.NewRecorder()
	handler.ServeHTTP(pfRec, pfReq)
	if pfRec.Code != http.StatusMultiStatus {
		t.Fatalf("PROPFIND status=%d, want 207", pfRec.Code)
	}
	if !strings.Contains(pfRec.Body.String(), "hello.txt") {
		t.Fatalf("expected hello.txt in PROPFIND XML, got: %s", pfRec.Body.String())
	}

	// 3. GET /hello.txt streams cached bytes from OpenDriveFS
	getReq := loopReq(httptest.NewRequest("GET", "/hello.txt", nil))
	getRec := httptest.NewRecorder()
	handler.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK || getRec.Body.String() != "hello" {
		t.Fatalf("GET /hello.txt = (%d, %q), want (200, \"hello\")", getRec.Code, getRec.Body.String())
	}
}

func TestOpenDriveFSPaginationAndRecursiveRemoveAll(t *testing.T) {
	deleted := map[string]bool{}
	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == "GET" && strings.HasSuffix(r.URL.Path, "/files"):
			cursor := r.URL.Query().Get("cursor")
			if cursor == "" {
				_, _ = w.Write([]byte(`{"drive_id":"drv_1","files":[{"document_id":"doc_1","drive_id":"drv_1","path":"folder/a.txt","filename":"a.txt","folder_id":"folder","format":"text/plain","is_binary":false,"size_bytes":1,"revision":1,"sha256":"a","updated_at":"2026-12-23T00:00:00Z"}],"next_cursor":"1","complete":false}`))
			} else {
				_, _ = w.Write([]byte(`{"drive_id":"drv_1","files":[{"document_id":"doc_2","drive_id":"drv_1","path":"folder/sub/b.txt","filename":"b.txt","folder_id":"folder/sub","format":"text/plain","is_binary":false,"size_bytes":1,"revision":1,"sha256":"b","updated_at":"2026-12-23T00:00:00Z"}],"next_cursor":null,"complete":true}`))
			}
		case r.Method == "DELETE" && strings.Contains(r.URL.Path, "/files/"):
			docID := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
			deleted[docID] = true
			_, _ = w.Write([]byte(`{"deleted":true}`))
		case strings.HasSuffix(r.URL.Path, "/events"):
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
	odfs, err := NewOpenDriveFS(client.New(apiSrv.URL, "od_key_test", "default"), "default", false, cache)
	if err != nil {
		t.Fatalf("NewOpenDriveFS: %v", err)
	}
	defer odfs.Close()

	// Both paginated files across cursor pages must be visible
	if _, err := odfs.Stat("folder/a.txt"); err != nil {
		t.Fatalf("expected page 1 file folder/a.txt: %v", err)
	}
	if _, err := odfs.Stat("folder/sub/b.txt"); err != nil {
		t.Fatalf("expected page 2 file folder/sub/b.txt: %v", err)
	}

	// Non-empty Remove on directory must fail instead of silently hiding files
	if err := odfs.Remove("folder"); err == nil {
		t.Fatalf("expected Remove on non-empty directory to fail")
	}

	// Recursive RemoveAll (used by WebDAV DELETE on folder) must soft-delete all child files
	if err := odfs.RemoveAll("folder"); err != nil {
		t.Fatalf("RemoveAll(folder): %v", err)
	}
	if !deleted["doc_1"] || !deleted["doc_2"] {
		t.Fatalf("expected both doc_1 and doc_2 deleted, got %v", deleted)
	}
}

// loopReq sets a loopback Host; httptest.NewRequest defaults to example.com,
// which the loopguard rebinding check rejects.
func loopReq(r *http.Request) *http.Request {
	r.Host = "127.0.0.1"
	return r
}
