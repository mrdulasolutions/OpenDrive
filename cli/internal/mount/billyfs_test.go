package mount

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
)

func TestFinderMultiChunkDocxCopyAndAppleDouble(t *testing.T) {
	const (
		docxName  = "1720-2PROV-20260819-Spec-claims-abs.docx"
		appleName = "._1720-2PROV-20260819-Spec-claims-abs.docx"
		chunkSize = 32 * 1024
		numChunks = 6
		totalSize = chunkSize * numChunks // 196,608 bytes
	)

	// Build deterministic 196,608-byte payload with ZIP/DOCX magic header.
	expectedPayload := make([]byte, totalSize)
	copy(expectedPayload[:4], []byte{'P', 'K', 0x03, 0x04})
	for i := 4; i < totalSize; i++ {
		expectedPayload[i] = byte((i*31 + i/chunkSize) & 0xff)
	}

	var mu sync.Mutex
	var uploadCount atomic.Int32
	var uploadedPaths []string
	var uploadedBodies [][]byte
	var uploadedExpectedRevs []string
	var apiErrors []string
	serverRev := 0

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/files":
			_, _ = w.Write([]byte(`{"drive_id":"drv_1","files":[],"complete":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/events":
			_, _ = w.Write([]byte(`{"events":[],"latest_seq":0}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/files":
			filePath := r.URL.Query().Get("path")
			expRevStr := r.URL.Query().Get("expected_revision")
			body, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			mu.Lock()
			if isLocalOnlyMeta(cleanRelPath(filePath)) {
				apiErrors = append(apiErrors, "unexpected API upload for OS metadata path: "+filePath)
			}
			if expRevStr != "" {
				expRev, _ := strconv.Atoi(expRevStr)
				if expRev != serverRev {
					apiErrors = append(apiErrors, "409 stale_version")
					mu.Unlock()
					w.WriteHeader(http.StatusConflict)
					_, _ = w.Write([]byte(`{"error":"stale_version","message":"version conflict"}`))
					return
				}
			}
			serverRev++
			rev := serverRev
			uploadedPaths = append(uploadedPaths, filePath)
			uploadedBodies = append(uploadedBodies, body)
			uploadedExpectedRevs = append(uploadedExpectedRevs, expRevStr)
			mu.Unlock()
			uploadCount.Add(1)

			_ = json.NewEncoder(w).Encode(map[string]any{
				"file": map[string]any{
					"document_id": "doc_docx_1",
					"drive_id":    "drv_1",
					"path":        filePath,
					"filename":    filePath,
					"folder_id":   "root",
					"format":      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
					"is_binary":   true,
					"size_bytes":  len(body),
					"revision":    rev,
					"sha256":      "docxsha256",
					"updated_at":  time.Now().UTC().Format(time.RFC3339),
				},
			})
		default:
			mu.Lock()
			apiErrors = append(apiErrors, "unexpected request: "+r.Method+" "+r.URL.Path)
			mu.Unlock()
			http.NotFound(w, r)
		}
	}))
	defer apiSrv.Close()

	cache, err := NewChunkCache(t.TempDir(), 4*1024*1024)
	if err != nil {
		t.Fatalf("NewChunkCache: %v", err)
	}
	odfs, err := NewOpenDriveFS(client.New(apiSrv.URL, "od_key_test", "default"), "default", false, cache)
	if err != nil {
		t.Fatalf("NewOpenDriveFS: %v", err)
	}
	odfs.flushDelay = 40 * time.Millisecond
	defer odfs.Close()

	// 1. Finder creates & writes AppleDouble metadata file (._*) and .DS_Store — must stay 100% in RAM.
	appleBytes := []byte("\x00\x05\x16\x07\x00\x02\x00\x00Mac OS X        AppleDoubleResourceFork")
	af, err := odfs.Create(appleName)
	if err != nil {
		t.Fatalf("Create(%s): %v", appleName, err)
	}
	if _, err := af.Write(appleBytes); err != nil {
		t.Fatalf("Write(%s): %v", appleName, err)
	}
	if err := af.Close(); err != nil {
		t.Fatalf("Close(%s): %v", appleName, err)
	}

	// Verify AppleDouble is readable via Stat + Open/Read for Finder verification.
	aInfo, err := odfs.Stat(appleName)
	if err != nil || aInfo.Size() != int64(len(appleBytes)) {
		t.Fatalf("Stat(%s) = (%v, %v), want size %d", appleName, aInfo, err, len(appleBytes))
	}
	afRead, err := odfs.Open(appleName)
	if err != nil {
		t.Fatalf("Open(%s): %v", appleName, err)
	}
	gotApple, err := io.ReadAll(afRead)
	_ = afRead.Close()
	if err != nil || !bytes.Equal(gotApple, appleBytes) {
		t.Fatalf("Read(%s) mismatch: err=%v len=%d", appleName, err, len(gotApple))
	}

	// Also exercise .DS_Store and .TemporaryItems in RAM.
	dsf, err := odfs.Create(".DS_Store")
	if err != nil {
		t.Fatalf("Create(.DS_Store): %v", err)
	}
	_, _ = dsf.Write([]byte("Bud1"))
	_ = dsf.Close()
	if err := odfs.MkdirAll(".TemporaryItems/folders.501", 0o755); err != nil {
		t.Fatalf("MkdirAll(.TemporaryItems): %v", err)
	}
	if err := odfs.Rename(".DS_Store", ".localized"); err != nil {
		t.Fatalf("Rename(.DS_Store -> .localized): %v", err)
	}
	if err := odfs.Remove(".localized"); err != nil {
		t.Fatalf("Remove(.localized): %v", err)
	}

	// 2. Finder CREATEs the 200 KB .docx (0 bytes) and applies mode/mtime via SETATTR,
	//    then sends 6 separate stateless OpenFile(O_WRONLY) -> Seek -> Write -> Close chunks.
	cf, err := odfs.OpenFile(docxName, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0o644)
	if err != nil {
		t.Fatalf("OpenFile CREATE %s: %v", docxName, err)
	}
	if err := cf.Close(); err != nil {
		t.Fatalf("Close CREATE %s: %v", docxName, err)
	}
	if err := odfs.Chmod(docxName, 0o644); err != nil {
		t.Fatalf("Chmod(%s): %v", docxName, err)
	}
	if err := odfs.Chtimes(docxName, time.Now(), time.Now().Add(-time.Hour)); err != nil {
		t.Fatalf("Chtimes(%s): %v", docxName, err)
	}

	for i := 0; i < numChunks; i++ {
		off := int64(i * chunkSize)
		wf, err := odfs.OpenFile(docxName, os.O_WRONLY, 0o644)
		if err != nil {
			t.Fatalf("chunk %d OpenFile(O_WRONLY): %v", i, err)
		}
		if _, err := wf.Seek(off, io.SeekStart); err != nil {
			t.Fatalf("chunk %d Seek(%d): %v", i, off, err)
		}
		n, err := wf.Write(expectedPayload[off : off+chunkSize])
		if err != nil || n != chunkSize {
			t.Fatalf("chunk %d Write: n=%d err=%v", i, n, err)
		}
		if err := wf.Close(); err != nil {
			t.Fatalf("chunk %d Close: %v", i, err)
		}
	}

	// 3. Immediately (before debounced flush completes):
	//    - Stat must report exact 196,608 bytes.
	//    - Read must return exact 196,608 bytes.
	//    - ReadDir must include the .docx and hide ._*/.TemporaryItems.
	info, err := odfs.Stat(docxName)
	if err != nil {
		t.Fatalf("Stat(%s): %v", docxName, err)
	}
	if info.Size() != totalSize {
		t.Fatalf("immediate Stat(%s).Size() = %d, want %d", docxName, info.Size(), totalSize)
	}

	rf, err := odfs.Open(docxName)
	if err != nil {
		t.Fatalf("Open(%s): %v", docxName, err)
	}
	gotRead, err := io.ReadAll(rf)
	_ = rf.Close()
	if err != nil {
		t.Fatalf("ReadAll(%s): %v", docxName, err)
	}
	if !bytes.Equal(gotRead, expectedPayload) {
		t.Fatalf("immediate Read(%s) bytes mismatch: got len=%d, want len=%d", docxName, len(gotRead), totalSize)
	}

	entries, err := odfs.ReadDir("")
	if err != nil {
		t.Fatalf("ReadDir root: %v", err)
	}
	foundDocx := false
	for _, e := range entries {
		if e.Name() == docxName {
			foundDocx = true
			if e.Size() != totalSize {
				t.Fatalf("ReadDir %s size = %d, want %d", docxName, e.Size(), totalSize)
			}
		}
		if strings.HasPrefix(e.Name(), "._") || e.Name() == ".DS_Store" || e.Name() == ".TemporaryItems" {
			t.Fatalf("ReadDir leaked OS metadata entry: %s", e.Name())
		}
	}
	if !foundDocx {
		t.Fatalf("ReadDir missing %s", docxName)
	}

	// 4. Wait for debounced flush to complete and verify ONE clean upload with exact full bytes.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if uploadCount.Load() >= 1 && odfs.getDirtyEntry(docxName) == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	// Give a brief grace window to ensure no duplicate second upload fires.
	time.Sleep(80 * time.Millisecond)

	if got := uploadCount.Load(); got != 1 {
		t.Fatalf("expected exactly 1 coalesced API upload, got %d (paths=%v)", got, uploadedPaths)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(apiErrors) > 0 {
		t.Fatalf("unexpected API errors: %v", apiErrors)
	}
	if len(uploadedPaths) != 1 || uploadedPaths[0] != docxName {
		t.Fatalf("unexpected uploadedPaths: %v", uploadedPaths)
	}
	if uploadedExpectedRevs[0] != "" {
		t.Fatalf("expected initial upload expected_revision to be omitted (0), got %q", uploadedExpectedRevs[0])
	}
	if !bytes.Equal(uploadedBodies[0], expectedPayload) {
		t.Fatalf("uploaded payload mismatch: got len=%d, want len=%d", len(uploadedBodies[0]), totalSize)
	}
}

func TestFinderParallelOutOfOrderChunksAndFlushAll(t *testing.T) {
	const (
		fileName  = "parallel.docx"
		chunkSize = 32 * 1024
		numChunks = 6
		totalSize = chunkSize * numChunks
	)

	expectedPayload := make([]byte, totalSize)
	for i := range expectedPayload {
		expectedPayload[i] = byte((i*17 + 3) & 0xff)
	}

	var mu sync.Mutex
	var uploads int
	var lastBody []byte
	var serverRev int
	var conflicts int

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/files":
			_, _ = w.Write([]byte(`{"drive_id":"drv_1","files":[],"complete":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/events":
			_, _ = w.Write([]byte(`{"events":[],"latest_seq":0}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/files":
			body, _ := io.ReadAll(r.Body)
			expRevStr := r.URL.Query().Get("expected_revision")
			mu.Lock()
			if expRevStr != "" {
				expRev, _ := strconv.Atoi(expRevStr)
				if expRev != serverRev {
					conflicts++
					mu.Unlock()
					w.WriteHeader(http.StatusConflict)
					_, _ = w.Write([]byte(`{"error":"stale_version"}`))
					return
				}
			}
			serverRev++
			rev := serverRev
			uploads++
			lastBody = body
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"file": map[string]any{
					"document_id": "doc_par_1",
					"drive_id":    "drv_1",
					"path":        fileName,
					"filename":    fileName,
					"size_bytes":  len(body),
					"revision":    rev,
					"sha256":      "sha_rev_" + strconv.Itoa(rev),
					"updated_at":  time.Now().UTC().Format(time.RFC3339),
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer apiSrv.Close()

	cache, err := NewChunkCache(t.TempDir(), 4*1024*1024)
	if err != nil {
		t.Fatalf("NewChunkCache: %v", err)
	}
	odfs, err := NewOpenDriveFS(client.New(apiSrv.URL, "od_key_test", "default"), "default", false, cache)
	if err != nil {
		t.Fatalf("NewOpenDriveFS: %v", err)
	}
	// Long debounce so FlushAll is responsible for pushing immediately.
	odfs.flushDelay = 5 * time.Second
	defer odfs.Close()

	f, err := odfs.Create(fileName)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	_ = f.Close()

	// Fire all 6 chunks concurrently and out of order (simulating NFSv3 async WRITE RPCs).
	var wg sync.WaitGroup
	order := []int{5, 2, 0, 4, 1, 3}
	for _, idx := range order {
		wg.Add(1)
		go func(chunkIdx int) {
			defer wg.Done()
			off := int64(chunkIdx * chunkSize)
			wf, err := odfs.OpenFile(fileName, os.O_RDWR, 0o644)
			if err != nil {
				t.Errorf("chunk %d OpenFile: %v", chunkIdx, err)
				return
			}
			if _, err := wf.Seek(off, io.SeekStart); err != nil {
				t.Errorf("chunk %d Seek: %v", chunkIdx, err)
				return
			}
			if _, err := wf.Write(expectedPayload[off : off+chunkSize]); err != nil {
				t.Errorf("chunk %d Write: %v", chunkIdx, err)
				return
			}
			if err := wf.Close(); err != nil {
				t.Errorf("chunk %d Close: %v", chunkIdx, err)
			}
		}(idx)
	}
	wg.Wait()

	if err := odfs.FlushAll(context.Background()); err != nil {
		t.Fatalf("FlushAll: %v", err)
	}

	mu.Lock()
	if conflicts != 0 {
		t.Fatalf("expected 0 409 conflicts, got %d", conflicts)
	}
	if uploads != 1 {
		t.Fatalf("expected 1 upload after FlushAll, got %d", uploads)
	}
	if !bytes.Equal(lastBody, expectedPayload) {
		t.Fatalf("uploaded body mismatch after parallel writes: len=%d want=%d", len(lastBody), totalSize)
	}
	mu.Unlock()

	// Subsequent overwrite on the now-existing file (revision 1 -> 2) via Truncate + Write + FlushAll.
	updatedPayload := []byte("updated-docx-v2")
	uf, err := odfs.OpenFile(fileName, os.O_RDWR|os.O_TRUNC, 0o644)
	if err != nil {
		t.Fatalf("OpenFile v2: %v", err)
	}
	if _, err := uf.Write(updatedPayload); err != nil {
		t.Fatalf("Write v2: %v", err)
	}
	_ = uf.Close()

	if err := odfs.FlushAll(context.Background()); err != nil {
		t.Fatalf("FlushAll v2: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if conflicts != 0 || uploads != 2 || serverRev != 2 || !bytes.Equal(lastBody, updatedPayload) {
		t.Fatalf("v2 flush state unexpected: conflicts=%d uploads=%d serverRev=%d body=%q", conflicts, uploads, serverRev, string(lastBody))
	}
}
