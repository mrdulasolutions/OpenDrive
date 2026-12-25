//go:build darwin && cgo

package main

/*
#include <stdlib.h>
char *readDrives(void);
int writeDrives(const char *);
void scheduleRestore(const char *);
void finishLink(void);
void showError(const char *);
*/
import "C"

import (
	"encoding/json"
	"errors"
	"net/url"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"time"
	"unsafe"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
	"golang.org/x/sys/unix"
)

// The origin and drive are stored alongside the secret in Keychain. Never
// take the destination for a saved pass from a link or from user defaults.
type savedDrive struct {
	Origin string
	Grant  grant
}
type activeDrive struct {
	savedDrive
	Path   string
	Volume *unix.Statfs_t
}
type menuDrive struct {
	ID, Name, Origin, Status       string
	Mounted, Saved, Busy, ReadOnly bool
}
type driveBook struct {
	sync.Mutex
	saved       map[string]savedDrive
	active      map[string]activeDrive
	busy        map[string]bool
	status      map[string]string
	unavailable bool
}

var book = newBook()
var writes sync.Mutex
var errKeychain = errors.New("Unlock your login Keychain and reopen OpenDrive.")

func newBook() *driveBook {
	return &driveBook{saved: map[string]savedDrive{}, active: map[string]activeDrive{}, busy: map[string]bool{}, status: map[string]string{}}
}

func displayError(err error) {
	msg := C.CString(err.Error())
	defer C.free(unsafe.Pointer(msg))
	C.showError(msg)
}
func (d savedDrive) valid() bool {
	g := d.Grant
	u, err := url.Parse(d.Origin)
	return err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil && d.Origin == "https://"+u.Host && !strings.ContainsAny(u.Host, "\\%") &&
		validID.MatchString(g.ID) && strings.HasPrefix(g.ID, "mac_") && validID.MatchString(g.DriveID) &&
		g.Remember && strings.HasPrefix(g.Token, "od_sbx_") && (g.Access == "read" || g.Access == "read_write")
}

// Called before AppKit accepts incoming URLs, so an empty or locked
// Keychain is never mistaken for an authorization to overwrite a saved item.
func loadDrives() {
	data := C.readDrives()
	if data == nil {
		book.unavailable = true
		return
	}
	defer C.free(unsafe.Pointer(data))
	var drives map[string]savedDrive
	if json.Unmarshal([]byte(C.GoString(data)), &drives) != nil || drives == nil {
		book.unavailable = true
		return
	}
	for id, d := range drives {
		if !d.valid() || d.Grant.ID != id {
			book.unavailable = true
			return
		}
	}
	book.saved = drives
}

func persist(drives map[string]savedDrive) error {
	data, err := json.Marshal(drives)
	if err != nil {
		return err
	}
	p := C.CString(string(data))
	defer C.free(unsafe.Pointer(p))
	if C.writeDrives(p) == 0 {
		return errKeychain
	}
	return nil
}

func (b *driveBook) change(d savedDrive, add bool, write func(map[string]savedDrive) error, confirm func() error) error {
	writes.Lock()
	defer writes.Unlock()
	b.Lock()
	if b.unavailable {
		b.Unlock()
		return errKeychain
	}
	previous := b.saved
	b.Unlock()
	next := make(map[string]savedDrive)
	for id, existing := range previous {
		if add && existing.Origin == d.Origin && existing.Grant.DriveID == d.Grant.DriveID {
			return errors.New("A login is already saved for this drive. To change access, eject and forget it first.")
		}
		if id != d.Grant.ID {
			next[id] = existing
		}
	}
	if add {
		if !d.valid() {
			return errors.New("Update your server to save drives.")
		}
		next[d.Grant.ID] = d
	}
	if err := write(next); err != nil {
		return err
	}
	if err := confirm(); err != nil {
		if rollback := write(previous); rollback != nil {
			b.Lock()
			b.unavailable = true
			b.Unlock()
			return rollback
		}
		return err
	}
	b.Lock()
	b.saved = next
	b.Unlock()
	return nil
}

func saveAtLogin(origin string, g grant, confirm func() error) error {
	return book.change(savedDrive{origin, g}, true, persist, confirm)
}

func connected(origin string, g grant, path string) {
	v, _ := volumeAt(path)
	book.Lock()
	defer book.Unlock()
	book.active[g.ID] = activeDrive{savedDrive{origin, g}, path, v}
	delete(book.status, g.ID)
	delete(book.busy, g.ID)
}
func disconnected(id string) {
	book.Lock()
	defer book.Unlock()
	delete(book.active, id)
}

func (b *driveBook) menu() []menuDrive {
	b.Lock()
	defer b.Unlock()
	rows := make([]menuDrive, 0)
	add := func(d savedDrive, mounted, saved bool) {
		g := d.Grant
		rows = append(rows, menuDrive{g.ID, g.Name, d.Origin, b.status[g.ID], mounted, saved, b.busy[g.ID], g.Access == "read"})
	}
	for id, d := range b.saved {
		if _, ok := b.active[id]; !ok {
			add(d, false, true)
		}
	}
	for id, d := range b.active {
		_, ok := b.saved[id]
		add(d.savedDrive, true, ok)
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Name < rows[j].Name })
	return rows
}

//export driveMenu
func driveMenu() *C.char {
	data, _ := json.Marshal(struct {
		Origin string
		Drives []menuDrive
	}{trustedOrigin, book.menu()})
	return C.CString(string(data))
}

func schedule(id string) {
	p := C.CString(id)
	defer C.free(unsafe.Pointer(p))
	C.scheduleRestore(p)
}

//export restoreDrives
func restoreDrives() {
	if book.unavailable {
		go displayError(errKeychain)
		return
	}
	for _, d := range book.menu() {
		if d.Saved && !d.Mounted {
			schedule(d.ID)
		}
	}
}

func resume(d savedDrive, quiet bool) error {
	g := d.Grant
	var current grant
	if err := post(d.Origin, g.ID+"/resume", g.Token, struct{}{}, &current); err != nil {
		return err
	}
	if current.DriveID != g.DriveID || current.Access != g.Access {
		return errRevoked
	}
	g.Name, g.Slug = current.Name, current.Slug
	return mountDrive(d.Origin, g, true, quiet)
}

func forget(d savedDrive) error {
	err := post(d.Origin, d.Grant.ID+"/close", d.Grant.Token, struct{}{}, nil)
	if err != nil && !errors.Is(err, errRevoked) {
		return err
	}
	return book.change(d, false, persist, func() error { return nil })
}

func onVolume(a activeDrive, action string) error {
	v, err := volumeAt(a.Path)
	if err != nil || v == nil || a.Volume == nil || v.Fsid != a.Volume.Fsid || unix.ByteSliceToString(v.Mntfromname[:]) != "127.0.0.1:/" {
		return errors.New("This drive is no longer connected.")
	}
	if action == "open" {
		return reveal(a.Path)
	}
	if action == "eject" {
		if exec.Command("/usr/sbin/diskutil", "unmount", a.Path).Run() != nil {
			return errors.New("Could not eject the drive. Save your work and close open files, then try again.")
		}
	}
	return nil
}

//export driveAction
func driveAction(rawID, rawAction *C.char) {
	id, action := C.GoString(rawID), C.GoString(rawAction)
	go func() {
		defer C.finishLink()
		book.Lock()
		d, saved := book.saved[id]
		a, mounted := book.active[id]
		if book.busy[id] || (!saved && !mounted) || (action == "auto" && (mounted || book.status[id] != "" && book.status[id] != retryMessage)) {
			book.Unlock()
			return
		}
		book.busy[id] = true
		delete(book.status, id)
		book.Unlock()
		var err error
		switch {
		case mounted && (action == "open" || action == "eject"):
			err = onVolume(a, action)
		case !mounted && action == "forget":
			err = forget(d)
		case !mounted && (action == "auto" || action == "connect"):
			err = resume(d, action == "auto")
		}
		book.Lock()
		delete(book.busy, id)
		retry := false
		if err != nil && !mounted && (action == "auto" || action == "connect") {
			var apiErr *client.APIError
			if errors.Is(err, errUnavailable) || errors.As(err, &apiErr) && (apiErr.Status >= 500 || apiErr.Status == 429) {
				retry = true
				book.status[id] = retryMessage
			} else if errors.Is(err, errRevoked) {
				book.status[id] = "Access ended · Forget and reconnect"
			} else {
				book.status[id] = "Could not connect"
			}
		}
		book.Unlock()
		if retry {
			time.AfterFunc(20*time.Second, func() {
				book.Lock()
				pending := book.status[id] == retryMessage
				book.Unlock()
				if pending {
					schedule(id)
				}
			})
		}
		if err != nil && action != "auto" {
			displayError(err)
		}
	}()
}

const retryMessage = "Waiting for network · Retrying"
