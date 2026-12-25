package mount

import (
	"context"
	"io/fs"
	"net/http"
	"os"
	"path"

	billy "github.com/go-git/go-billy/v5"
	"github.com/mrdulasolutions/OpenDrive/cli/internal/loopguard"
	"golang.org/x/net/webdav"
)

// billyWebDAVFS adapts OpenDriveFS (billy.Filesystem) to golang.org/x/net/webdav.FileSystem
// so Windows 10/11 File Explorer (WebClient MiniRedirector) can mount drives natively
// without installing WinFsp or any kernel drivers.
type billyWebDAVFS struct {
	bfs *OpenDriveFS
}

func NewWebDAVHandler(odfs *OpenDriveFS) http.Handler {
	// Guard against DNS rebinding / CSRF from web pages; see package loopguard.
	return loopguard.Wrap(&webdav.Handler{
		FileSystem: &billyWebDAVFS{bfs: odfs},
		LockSystem: webdav.NewMemLS(),
	})
}

func (w *billyWebDAVFS) Mkdir(ctx context.Context, name string, perm os.FileMode) error {
	return w.bfs.MkdirAll(name, perm)
}

func (w *billyWebDAVFS) OpenFile(ctx context.Context, name string, flag int, perm os.FileMode) (webdav.File, error) {
	rel := cleanRelPath(name)
	info, statErr := w.bfs.Stat(rel)
	if statErr == nil && info.IsDir() {
		return &webdavDirFile{bfs: w.bfs, relPath: rel, info: info}, nil
	}
	f, err := w.bfs.OpenFile(rel, flag, perm)
	if err != nil {
		return nil, err
	}
	return &webdavRegularFile{bfs: w.bfs, relPath: rel, f: f}, nil
}

func (w *billyWebDAVFS) RemoveAll(ctx context.Context, name string) error {
	return w.bfs.RemoveAll(name)
}

func (w *billyWebDAVFS) Rename(ctx context.Context, oldName, newName string) error {
	return w.bfs.Rename(oldName, newName)
}

func (w *billyWebDAVFS) Stat(ctx context.Context, name string) (os.FileInfo, error) {
	return w.bfs.Stat(name)
}

type webdavRegularFile struct {
	bfs     *OpenDriveFS
	relPath string
	f       billy.File
}

func (r *webdavRegularFile) Close() error                         { return r.f.Close() }
func (r *webdavRegularFile) Read(p []byte) (int, error)           { return r.f.Read(p) }
func (r *webdavRegularFile) Seek(off int64, w int) (int64, error) { return r.f.Seek(off, w) }
func (r *webdavRegularFile) Write(p []byte) (int, error)          { return r.f.Write(p) }
func (r *webdavRegularFile) Readdir(count int) ([]fs.FileInfo, error) {
	return nil, os.ErrInvalid
}
func (r *webdavRegularFile) Stat() (os.FileInfo, error) {
	if info, err := r.bfs.Stat(r.relPath); err == nil {
		return info, nil
	}
	return &odFileInfo{name: path.Base(r.relPath), mode: 0o644}, nil
}

type webdavDirFile struct {
	bfs     *OpenDriveFS
	relPath string
	info    os.FileInfo
	entries []os.FileInfo
	offset  int
}

func (d *webdavDirFile) Close() error                         { return nil }
func (d *webdavDirFile) Read(p []byte) (int, error)           { return 0, os.ErrInvalid }
func (d *webdavDirFile) Seek(off int64, w int) (int64, error) { return 0, nil }
func (d *webdavDirFile) Write(p []byte) (int, error)          { return 0, os.ErrPermission }
func (d *webdavDirFile) Stat() (os.FileInfo, error)           { return d.info, nil }
func (d *webdavDirFile) Readdir(count int) ([]fs.FileInfo, error) {
	if d.entries == nil {
		entries, err := d.bfs.ReadDir(d.relPath)
		if err != nil {
			return nil, err
		}
		d.entries = entries
	}
	if count <= 0 {
		out := d.entries[d.offset:]
		d.offset = len(d.entries)
		return out, nil
	}
	if d.offset >= len(d.entries) {
		return nil, os.ErrNotExist
	}
	end := d.offset + count
	if end > len(d.entries) {
		end = len(d.entries)
	}
	out := d.entries[d.offset:end]
	d.offset = end
	return out, nil
}
