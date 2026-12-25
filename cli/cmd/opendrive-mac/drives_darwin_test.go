//go:build darwin && cgo

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func demoDrive() savedDrive {
	return savedDrive{"https://example.org", grant{ID: "mac_test", DriveID: "drive", Name: "Demo", Access: "read", Remember: true, Token: "od_sbx_dummy"}}
}

func TestSavedDrives(t *testing.T) {
	b := newBook()
	drive := demoDrive()
	var stored map[string]savedDrive
	write := func(ds map[string]savedDrive) error { stored = ds; return nil }
	confirmed := 0
	confirm := func() error { confirmed++; return nil }
	if err := b.change(drive, true, func(map[string]savedDrive) error { return errKeychain }, confirm); err == nil || confirmed != 0 {
		t.Fatal("promoted without Keychain")
	}
	if err := b.change(drive, true, write, func() error { return errUnavailable }); err == nil || len(stored) != 0 {
		t.Fatal("failed setup persisted")
	}
	if err := b.change(drive, true, write, confirm); err != nil {
		t.Fatal(err)
	}
	if err := b.change(drive, true, write, confirm); err == nil || confirmed != 1 {
		t.Fatal("duplicate credential")
	}
	other := drive
	other.Grant.ID = "mac_next"
	other.Grant.DriveID = "drive2"
	if err := b.change(other, true, write, confirm); err != nil {
		t.Fatal(err)
	}
	b.active[drive.Grant.ID] = activeDrive{savedDrive: drive}
	menu := b.menu()
	data, _ := json.Marshal(menu)
	if len(menu) != 2 || !menu[0].Saved || !menu[0].ReadOnly || menu[0].Mounted == menu[1].Mounted || strings.Contains(string(data), drive.Grant.Token) {
		t.Fatal("incorrect menu state or secret in menu")
	}
	delete(b.active, drive.Grant.ID)
	if err := b.change(drive, false, write, confirm); err != nil || len(stored) != 1 || stored[other.Grant.ID].Grant.DriveID != "drive2" {
		t.Fatal("forget affected another drive")
	}
}

func TestSavedScope(t *testing.T) {
	d := demoDrive()
	for _, bad := range []string{"http://host", "https://user@host", "https://host/other", "https://host?token=123"} {
		d.Origin = bad
		if d.valid() {
			t.Errorf("invalid origin %q", bad)
		}
	}
	d = demoDrive()
	d.Grant.Remember = false
	if d.valid() {
		t.Fatal("temporary pass persisted")
	}
	d = demoDrive()
	d.Grant.Token = "od_key_dummy"
	if d.valid() {
		t.Fatal("saved workspace credential")
	}
	d = demoDrive()
	for _, scenario := range []struct {
		status int
		body   string
		want   error
	}{
		{401, "", errRevoked}, {503, "", errUnavailable}, {200, `{"drive_id":"other","access":"read"}`, errRevoked}, {200, `{"drive_id":"drive","access":"read_write"}`, errRevoked},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(scenario.status)
			fmt.Fprint(w, scenario.body)
		}))
		d.Origin = server.URL
		if err := resume(d, true); !errors.Is(err, scenario.want) {
			t.Errorf("got %v", err)
		}
		server.Close()
	}
}

// Explicit local integration test, using only a synthetic localhost drive.
// Keep every mount point and all configuration inside a temporary directory.
func TestRestoreRealVolume(t *testing.T) {
	if os.Getenv("OPENDRIVE_TEST_VOLUME") != "1" {
		t.Skip("requires macOS NFS mounts")
	}
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer od_sbx_dummy" {
			t.Error("wrong drive pass")
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/v1/finder/mac_test/resume":
			fmt.Fprint(w, `{"drive_id":"drive","access":"read","name":"ODRestartQA"}`)
		case "/v1/drives/drive/events":
			fmt.Fprint(w, `{"events":[],"latest_seq":0}`)
		case "/v1/drives/drive/files":
			fmt.Fprint(w, `{"folders":[{"path":"Restored"}],"files":[],"complete":true}`)
		default:
			t.Errorf("unexpected %s", r.URL.Path)
			w.WriteHeader(400)
		}
	}))
	defer server.Close()
	d := demoDrive()
	d.Origin = server.URL
	d.Grant.Expires = time.Now().Add(-24 * time.Hour)
	book.saved[d.Grant.ID] = d
	defer delete(book.saved, d.Grant.ID)
	original := pinLocation
	defer func() { pinLocation = original }()
	ready := make(chan string, 1)
	pinLocation = func(path string) { ready <- path }
	for cycle := 0; cycle < 2; cycle++ {
		done := make(chan error, 1)
		go func() { done <- resume(d, true) }()
		select {
		case path := <-ready:
			book.Lock()
			active := book.active[d.Grant.ID]
			book.Unlock()
			if path != filepath.Join(home, "OpenDrive", "ODRestartQA") {
				t.Fatal("wrong target")
			}
			if info, err := os.Stat(filepath.Join(path, "Restored")); err != nil || !info.IsDir() {
				t.Error("missing restored folder", err)
			}
			if err := onVolume(active, "eject"); err != nil {
				t.Fatal(err)
			}
		case err := <-done:
			t.Fatal("unexpected early exit", err)
		case <-time.After(30 * time.Second):
			t.Fatal("restore timed out")
		}
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("drive remained mounted")
		}
		rows := book.menu()
		if len(rows) != 1 || !rows[0].Saved || rows[0].Mounted {
			t.Fatal("eject forgot or re-mounted the drive")
		}
	}
}
