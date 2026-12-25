//go:build darwin && cgo

// OpenDrive for Mac. AppKit owns the main thread. Each NFS volume runs in
// its own goroutine until it is ejected, without a terminal.
package main

/*
#cgo CFLAGS: -fblocks -Wno-deprecated-declarations
#cgo sparkle CFLAGS: -DOPENDRIVE_SPARKLE=1
#cgo LDFLAGS: -framework Cocoa -framework CoreServices -framework Security -framework ServiceManagement
#include <stdlib.h>
void runApp(void);
void finishLink(void);
void pinVolume(const char *);
int enableLogin(void);
int openVolume(const char *);
int confirmServer(const char *);
void showError(const char *);
*/
import "C"

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
	"github.com/mrdulasolutions/OpenDrive/cli/internal/config"
	"github.com/mrdulasolutions/OpenDrive/cli/internal/mount"
	"golang.org/x/sys/unix"
)

func init() { runtime.LockOSThread() }
func main() { loadDrives(); C.runApp() }

var trustedOrigin string // Optional distribution-specific HTTPS origin.
var setup sync.Mutex
var validTicket = regexp.MustCompile("^[0-9a-f-]{72}$")
var validID = regexp.MustCompile("^[a-zA-Z0-9_-]{1,96}$")

type grant struct {
	Remember bool      `json:"remember"`
	ID       string    `json:"id"`
	DriveID  string    `json:"drive_id"`
	Slug     string    `json:"slug"`
	Name     string    `json:"name"`
	Access   string    `json:"access"`
	Token    string    `json:"token"`
	Expires  time.Time `json:"expires_at"`
}

func parseLink(link string) (string, string, error) {
	invalid := errors.New("Invalid Finder link. Start from the Mount drive page in OpenDrive.")
	u, err := url.Parse(link)
	if err != nil || len(link) > 1024 || u.Scheme != "opendrive" || u.Host != "mount" || u.User != nil || (u.Path != "" && u.Path != "/") || u.Fragment != "" {
		return "", "", invalid
	}
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil || len(q) != 2 || len(q["server"]) != 1 || len(q["ticket"]) != 1 || !validTicket.MatchString(q.Get("ticket")) {
		return "", "", invalid
	}
	origin := q.Get("server")
	server, err := url.Parse(origin)
	if err != nil || server.Scheme != "https" || server.Hostname() == "" || server.User != nil || origin != "https://"+server.Host || strings.ContainsAny(server.Host, "\\%") {
		return "", "", invalid
	}
	return origin, q.Get("ticket"), nil
}

//export openLink
func openLink(raw *C.char) {
	link := C.GoString(raw)
	go func() {
		defer C.finishLink()
		if err := connect(link); err != nil {
			msg := C.CString(err.Error())
			defer C.free(unsafe.Pointer(msg))
			C.showError(msg)
		}
	}()
}

var errUnavailable = errors.New("The workspace could not be reached. Check your connection and try again.")
var errRevoked = errors.New("Access has ended. Forget this drive, then use Mount drive in the web app to reconnect.")

func post(origin, path, token string, body any, result any) error {
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequest("POST", origin+"/v1/finder/"+path, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	httpClient := &http.Client{Timeout: 15 * time.Second, CheckRedirect: rejectRedirect}
	res, err := httpClient.Do(req)
	if err != nil {
		return errUnavailable
	}
	defer res.Body.Close()
	if res.StatusCode >= 500 || res.StatusCode == 429 {
		return errUnavailable
	}
	if res.StatusCode == 401 || res.StatusCode == 403 || (res.StatusCode == 410 && path != "claim") {
		return errRevoked
	}
	if res.StatusCode != 200 {
		return errors.New("The connection link expired or was already used. Click Open in Finder again.")
	}
	if result != nil {
		return json.NewDecoder(io.LimitReader(res.Body, 8192)).Decode(result)
	}
	return nil
}

func rejectRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// Only one path component is derived from a remote name. Do not mount over
// user files, symbolic links or an unrelated drive.
func targetPath(root, name string) (string, error) {
	name = strings.Join(strings.Fields(name), "-")
	if name == "" || strings.HasPrefix(name, ".") || strings.ContainsAny(name, "/\\:\x00") || len(name) > 200 ||
		strings.IndexFunc(name, func(r rune) bool { return r < 32 || r == 127 }) >= 0 {
		return "", errors.New("Choose a drive name without path separators or a leading dot.")
	}
	target := filepath.Join(root, name)
	for _, p := range []string{root, target} {
		info, err := os.Lstat(p)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("The OpenDrive location is not a plain directory.")
		}
	}
	return target, nil
}

func volumeAt(path string) (*unix.Statfs_t, error) {
	n, err := unix.Getfsstat(nil, unix.MNT_NOWAIT)
	if err != nil {
		return nil, err
	}
	mounts := make([]unix.Statfs_t, n+16)
	n, err = unix.Getfsstat(mounts, unix.MNT_NOWAIT)
	if err != nil {
		return nil, err
	}
	for i := 0; i < n && i < len(mounts); i++ {
		if strings.EqualFold(unix.ByteSliceToString(mounts[i].Mntonname[:]), path) {
			return &mounts[i], nil
		}
	}
	return nil, nil
}

var pinLocation = func(path string) {
	p := C.CString(path)
	defer C.free(unsafe.Pointer(p))
	C.pinVolume(p)
}

func reveal(path string) error {
	p := C.CString(path)
	defer C.free(unsafe.Pointer(p))
	if C.openVolume(p) == 0 {
		return fmt.Errorf("Drive connected. Open %s in Finder.", path)
	}
	return nil
}

func connect(link string) error {
	origin, ticket, err := parseLink(link)
	if err != nil {
		return err
	}
	if origin != trustedOrigin {
		host := C.CString(origin)
		defer C.free(unsafe.Pointer(host))
		if C.confirmServer(host) == 0 {
			return nil
		}
	}
	var g grant
	if err := post(origin, "claim", "", map[string]string{"ticket": ticket}, &g); err != nil {
		return err
	}
	if !validID.MatchString(g.DriveID) || !validID.MatchString(g.ID) || !strings.HasPrefix(g.Token, "od_sbx_") || (g.Access != "read" && g.Access != "read_write") || time.Until(g.Expires) < time.Minute {
		return errors.New("The workspace returned an invalid drive authorization.")
	}
	return mountDrive(origin, g, false, false)
}

// Restores reuse only the drive credential that was saved in Keychain.
// A new link still has a short setup window and its own result to report.
func mountDrive(origin string, g grant, restored, quiet bool) error {
	saved := restored
	reported, retired := false, false
	report := func(state string) {
		if restored {
			return
		}
		reported = true
		err := post(origin, g.ID+"/result", g.Token, map[string]string{"state": state}, nil)
		retired = err == nil && state != "mounted" && state != "connected"
	}
	// Report setup errors before closing the grant. A revoked credential
	// cannot submit a result, leaving the console waiting for the app.
	defer func() {
		if !reported {
			report("failed")
		}
		if !retired && !saved {
			_ = post(origin, g.ID+"/close", g.Token, struct{}{}, nil)
		}
	}()
	root, err := config.DefaultMountBaseDir()
	if err != nil {
		return err
	}
	setup.Lock()
	locked := true
	defer func() {
		if locked {
			setup.Unlock()
		}
	}()
	target, err := targetPath(root, g.Name)
	if err != nil {
		return err
	}
	readOnly := g.Access == "read"
	volume, err := volumeAt(target)
	if err != nil {
		return err
	}
	if volume != nil {
		records, err := config.LoadMounts()
		if err != nil {
			return err
		}
		for _, r := range records {
			if strings.EqualFold(r.MountPath, target) && r.BaseURL == origin && (r.Drive == g.DriveID || r.Drive == g.Slug) && r.ReadOnly == readOnly &&
				unix.ByteSliceToString(volume.Mntfromname[:]) == "127.0.0.1:/" && (volume.Flags&unix.MNT_RDONLY != 0) == readOnly {
				if restored {
					return errors.New("This volume is already connected. Eject it before reconnecting.")
				}
				if err := reveal(target); err != nil {
					return err
				}
				report("opened")
				return nil
			}
		}
		report("busy")
		return errors.New("Another volume or access mode is in use here. Eject it in Finder first.")
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	entries, err := os.ReadDir(target)
	if (err != nil && !os.IsNotExist(err)) || len(entries) > 0 {
		report("busy")
		return fmt.Errorf("Move any local files out of %s before connecting. No files were changed.", target)
	}
	api := client.New(origin, g.Token, g.DriveID)
	api.CFAccessClientID, api.CFAccessClientSecret = "", ""
	api.HTTP.CheckRedirect = rejectRedirect
	detached := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var deadline *time.Timer
	if !restored {
		deadline = time.AfterFunc(time.Until(g.Expires.Add(-30*time.Second)), cancel)
		defer deadline.Stop()
	}
	defer disconnected(g.ID)
	return mount.Run(ctx, api, mount.Options{DriveID: g.DriveID, MountPath: target, ReadOnly: readOnly, CacheBytes: 10 << 30, Detached: detached,
		Mounted: func(path string) {
			locked = false
			setup.Unlock()
			go watchVolume(ctx, path, detached)
			connected(origin, g, path)
			if quiet {
				pinLocation(path)
				return
			}
			openErr := reveal(path)
			if restored {
				if openErr != nil {
					displayError(openErr)
				}
				return
			}
			if g.Remember {
				err := saveAtLogin(origin, g, func() error {
					if C.enableLogin() == 0 {
						return errors.New("Allow OpenDrive in System Settings → General → Login Items, then eject and try again.")
					}
					return post(origin, g.ID+"/result", g.Token, map[string]string{"state": "saved"}, nil)
				})
				if err == nil {
					deadline.Stop()
					saved, reported = true, true
				} else {
					report("connected")
					displayError(fmt.Errorf("This connection is temporary. %w", err))
				}
			} else if openErr != nil {
				report("connected")
			} else {
				report("mounted")
			}
			if openErr != nil {
				displayError(openErr)
			}
		},
	})
}

func watchVolume(ctx context.Context, path string, detached chan struct{}) {
	first, err := volumeAt(path)
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			current, e := volumeAt(path)
			if e == nil && (current == nil || (err == nil && first != nil && current.Fsid != first.Fsid)) {
				close(detached)
				return
			}
		}
	}
}
