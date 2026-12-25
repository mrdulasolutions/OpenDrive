package mount

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
)

func TestFolderRoundTrip(t *testing.T) {
	var mu sync.Mutex
	folder := ""
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/drives/drive/files":
			if r.URL.Query().Get("include_folders") != "true" {
				t.Error("missing folder option")
			}
			rows := []client.FolderEntry{}
			if folder != "" {
				rows = append(rows, client.FolderEntry{Path: folder})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"folders": rows, "files": []client.FileEntry{}, "complete": true})
		case "/v1/drives/drive/events":
			_, _ = w.Write([]byte(`{"events":[],"latest_seq":0}`))
		case "/v1/drives/drive/folders":
			calls++
			var body struct{ Path, To string }
			_ = json.NewDecoder(r.Body).Decode(&body)
			if strings.HasPrefix(body.Path, "Denied") {
				http.Error(w, "read only", 403)
				return
			}
			switch r.Method {
			case "POST":
				folder = body.Path
			case "PATCH":
				if folder != body.Path {
					t.Error("wrong source")
				}
				folder = body.To
			case "DELETE":
				folder = ""
			default:
				t.Errorf("unexpected method %s", r.Method)
			}
			_, _ = w.Write([]byte("{}"))
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	cache, err := NewChunkCache(t.TempDir(), 1024*1024)
	if err != nil {
		t.Fatal(err)
	}
	api := client.New(srv.URL, "od_key_test", "drive")
	open := func(ro bool) *OpenDriveFS {
		fs, err := NewOpenDriveFS(api, "drive", ro, cache)
		if err != nil {
			t.Fatal(err)
		}
		return fs
	}
	first := open(false)
	if err := first.MkdirAll(".TemporaryItems/local", 0755); err != nil {
		t.Fatal(err)
	}
	if err := first.MkdirAll("Denied", 0755); !os.IsPermission(err) {
		t.Fatalf("expected denial: %v", err)
	}
	if _, err := first.Stat("Denied"); !os.IsNotExist(err) {
		t.Fatal("failed creation left a phantom folder")
	}
	if err := first.MkdirAll("Plans/New folder", 0755); err != nil {
		t.Fatal(err)
	}
	if err := first.Rename("Plans/New folder", "Plans/Reports"); err != nil {
		t.Fatal(err)
	}
	first.Close()

	second := open(false)
	defer second.Close()
	for _, name := range []string{"Plans", "Plans/Reports"} {
		if info, err := second.Stat(name); err != nil || !info.IsDir() {
			t.Fatalf("folder %s missing after remount", name)
		}
	}
	read := open(true)
	defer read.Close()
	if err := read.MkdirAll("Denied", 0755); !os.IsPermission(err) {
		t.Fatal("read-only mount allowed folder creation")
	}
	if err := second.Remove("Plans/Reports"); err != nil {
		t.Fatal(err)
	}
	if err := read.applyEvents(context.Background(), []client.DriveEvent{{Type: "folder.deleted"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := read.Stat("Plans/Reports"); !os.IsNotExist(err) {
		t.Fatal("deleted folder returned after refresh")
	}
	mu.Lock()
	defer mu.Unlock()
	if calls != 4 {
		t.Fatalf("unexpected directory mutations: %d", calls)
	}
}
