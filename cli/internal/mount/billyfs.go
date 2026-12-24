package mount

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"sort"
	"strings"
	"sync"
	"time"

	billy "github.com/go-git/go-billy/v5"
	"github.com/opendrive-oss/opendrive/cli/internal/client"
)

// OpenDriveFS implements billy.Filesystem backed by the OpenDrive HTTP API,
// lazy chunked R2 byte-range streaming, and optimistic-revision write-back.
type OpenDriveFS struct {
	api      *client.Client
	driveID  string
	readOnly bool
	cache    *ChunkCache

	mu        sync.RWMutex
	files     map[string]client.FileEntry
	dirs      map[string]time.Time
	latestSeq int64
	stopCh    chan struct{}
}

func NewOpenDriveFS(api *client.Client, driveID string, readOnly bool, cache *ChunkCache) (*OpenDriveFS, error) {
	fs := &OpenDriveFS{
		api:      api,
		driveID:  driveID,
		readOnly: readOnly,
		cache:    cache,
		files:    make(map[string]client.FileEntry),
		dirs:     map[string]time.Time{"": time.Now()},
		stopCh:   make(chan struct{}),
	}
	if err := fs.Refresh(context.Background()); err != nil {
		return nil, err
	}
	go fs.pollEventsLoop()
	return fs, nil
}

func (fs *OpenDriveFS) Close() {
	select {
	case <-fs.stopCh:
	default:
		close(fs.stopCh)
	}
}

func (fs *OpenDriveFS) Refresh(ctx context.Context) error {
	allFiles, err := fs.api.ListAllFiles(ctx, fs.driveID, false)
	if err != nil {
		return err
	}
	_, seq, _ := fs.api.ListEvents(ctx, fs.driveID, 0)

	fs.mu.Lock()
	defer fs.mu.Unlock()
	fs.files = make(map[string]client.FileEntry, len(allFiles))
	if _, ok := fs.dirs[""]; !ok {
		fs.dirs[""] = time.Now()
	}
	for _, f := range allFiles {
		norm := cleanRelPath(f.Path)
		fs.files[norm] = f
		fs.ensureParentDirsLocked(norm)
	}
	if seq > fs.latestSeq {
		fs.latestSeq = seq
	}
	return nil
}

const maxDeltaSyncEvents = 20

func (fs *OpenDriveFS) pollEventsLoop() {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-fs.stopCh:
			return
		case <-ticker.C:
			_ = fs.SyncEvents(context.Background())
		}
	}
}

// SyncEvents pulls new drive events since latestSeq and applies incremental
// in-memory patches, falling back to a full Refresh only when needed.
func (fs *OpenDriveFS) SyncEvents(ctx context.Context) error {
	fs.mu.RLock()
	since := fs.latestSeq
	fs.mu.RUnlock()

	events, latest, err := fs.api.ListEvents(ctx, fs.driveID, since)
	if err != nil {
		return err
	}
	if len(events) == 0 {
		if latest > since {
			fs.mu.Lock()
			if latest > fs.latestSeq {
				fs.latestSeq = latest
			}
			fs.mu.Unlock()
		}
		return nil
	}

	if err := fs.applyEvents(ctx, events); err != nil {
		return err
	}

	fs.mu.Lock()
	if latest > fs.latestSeq {
		fs.latestSeq = latest
	}
	for _, ev := range events {
		if ev.Seq > fs.latestSeq {
			fs.latestSeq = ev.Seq
		}
	}
	fs.mu.Unlock()
	return nil
}

func (fs *OpenDriveFS) applyEvents(ctx context.Context, events []client.DriveEvent) error {
	if len(events) > maxDeltaSyncEvents {
		return fs.Refresh(ctx)
	}
	for _, ev := range events {
		if ev.Type == "snapshot.restored" {
			return fs.Refresh(ctx)
		}
	}

	for _, ev := range events {
		switch ev.Type {
		case "file.deleted", "file.purged":
			fs.removeFileFromCache(ev.Path, ev.DocumentID)

		case "file.created", "file.updated", "file.merged", "file.restored":
			targetID := ev.DocumentID
			if targetID == "" {
				targetID = ev.Path
			}
			if targetID == "" {
				return fs.Refresh(ctx)
			}
			entry, err := fs.api.GetFile(ctx, fs.driveID, targetID)
			if err != nil {
				return fs.Refresh(ctx)
			}
			if entry.DeletedAt != nil {
				fs.removeFileFromCache(entry.Path, entry.DocumentID)
				continue
			}
			rel := cleanRelPath(entry.Path)
			fs.mu.Lock()
			for oldPath, existing := range fs.files {
				if existing.DocumentID == entry.DocumentID && oldPath != rel {
					delete(fs.files, oldPath)
				}
			}
			fs.files[rel] = *entry
			fs.ensureParentDirsLocked(rel)
			fs.mu.Unlock()
		}
	}
	return nil
}

func (fs *OpenDriveFS) removeFileFromCache(filePath, docID string) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	removed := false
	if filePath != "" {
		rel := cleanRelPath(filePath)
		if _, ok := fs.files[rel]; ok {
			delete(fs.files, rel)
			removed = true
		}
	}
	if !removed && docID != "" {
		for p, existing := range fs.files {
			if existing.DocumentID == docID {
				delete(fs.files, p)
				break
			}
		}
	}
}

func cleanRelPath(p string) string {
	p = strings.ReplaceAll(p, "\\", "/")
	p = path.Clean("/" + p)
	return strings.TrimPrefix(p, "/")
}

func (fs *OpenDriveFS) ensureParentDirsLocked(rel string) {
	dir := path.Dir(rel)
	for dir != "." && dir != "/" && dir != "" {
		if _, ok := fs.dirs[dir]; !ok {
			fs.dirs[dir] = time.Now()
		}
		next := path.Dir(dir)
		if next == dir {
			break
		}
		dir = next
	}
}

func (fs *OpenDriveFS) Capabilities() billy.Capability {
	if fs.readOnly {
		return billy.ReadCapability | billy.SeekCapability
	}
	return billy.WriteCapability | billy.ReadCapability | billy.ReadAndWriteCapability | billy.SeekCapability | billy.TruncateCapability
}

func (fs *OpenDriveFS) Create(filename string) (billy.File, error) {
	return fs.OpenFile(filename, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0o644)
}

func (fs *OpenDriveFS) Open(filename string) (billy.File, error) {
	return fs.OpenFile(filename, os.O_RDONLY, 0)
}

func (fs *OpenDriveFS) OpenFile(filename string, flag int, perm os.FileMode) (billy.File, error) {
	rel := cleanRelPath(filename)
	isWrite := flag&(os.O_WRONLY|os.O_RDWR|os.O_CREATE|os.O_TRUNC|os.O_APPEND) != 0
	if isWrite && fs.readOnly {
		return nil, os.ErrPermission
	}

	fs.mu.RLock()
	entry, exists := fs.files[rel]
	_, isDir := fs.dirs[rel]
	fs.mu.RUnlock()

	if isDir {
		return nil, os.ErrInvalid
	}
	if !exists && flag&os.O_CREATE == 0 {
		return nil, os.ErrNotExist
	}

	h := &odFileHandle{
		fs:          fs,
		relPath:     rel,
		flag:        flag,
		exists:      exists,
		entry:       entry,
		expectedRev: entry.Revision,
	}

	if isWrite {
		if exists && flag&os.O_TRUNC == 0 {
			// Hydrate existing content into local write buffer before mutating
			if entry.SizeBytes > 0 {
				data, err := fs.readAllBytes(entry)
				if err != nil {
					return nil, err
				}
				h.writeBuf = data
			}
		} else {
			h.writeBuf = []byte{}
		}
		h.writeMode = true
		if flag&os.O_APPEND != 0 {
			h.offset = int64(len(h.writeBuf))
		}
		if !exists {
			h.dirty = true
		}
	}

	return h, nil
}

func (fs *OpenDriveFS) readAllBytes(entry client.FileEntry) ([]byte, error) {
	if entry.SizeBytes == 0 {
		return []byte{}, nil
	}
	out := make([]byte, entry.SizeBytes)
	var pos int64
	for pos < entry.SizeBytes {
		n, err := fs.readRangeCached(entry, pos, out[pos:])
		pos += int64(n)
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	return out[:pos], nil
}

func (fs *OpenDriveFS) readRangeCached(entry client.FileEntry, offset int64, dst []byte) (int, error) {
	if offset >= entry.SizeBytes {
		return 0, io.EOF
	}
	remaining := entry.SizeBytes - offset
	toRead := int64(len(dst))
	if toRead > remaining {
		toRead = remaining
	}

	var copied int64
	for copied < toRead {
		curOffset := offset + copied
		chunkIdx := curOffset / ChunkSize
		chunkOffset := curOffset % ChunkSize

		chunkData, hit := fs.cache.GetByHash(entry.SHA256, entry.DocumentID, entry.Revision, chunkIdx)
		if !hit {
			fetchStart := chunkIdx * ChunkSize
			fetchLen := ChunkSize
			if fetchStart+fetchLen > entry.SizeBytes {
				fetchLen = entry.SizeBytes - fetchStart
			}
			fetched, err := fs.api.ReadBytesRange(context.Background(), fs.driveID, entry.DocumentID, fetchStart, fetchLen)
			if err != nil {
				return int(copied), err
			}
			fs.cache.PutByHash(entry.SHA256, entry.DocumentID, entry.Revision, chunkIdx, fetched)
			chunkData = fetched
		}

		if chunkOffset >= int64(len(chunkData)) {
			break
		}
		n := copy(dst[copied:toRead], chunkData[chunkOffset:])
		if n == 0 {
			break
		}
		copied += int64(n)
	}
	if copied == 0 {
		return 0, io.EOF
	}
	return int(copied), nil
}

func (fs *OpenDriveFS) Stat(filename string) (os.FileInfo, error) {
	rel := cleanRelPath(filename)
	fs.mu.RLock()
	defer fs.mu.RUnlock()

	if f, ok := fs.files[rel]; ok {
		return fileInfoFromEntry(f), nil
	}
	if ts, ok := fs.dirs[rel]; ok {
		name := path.Base(rel)
		if rel == "" {
			name = "/"
		}
		return &odFileInfo{name: name, size: 0, mode: os.ModeDir | 0o755, modTime: ts, isDir: true}, nil
	}
	return nil, os.ErrNotExist
}

func (fs *OpenDriveFS) Rename(oldpath, newpath string) error {
	if fs.readOnly {
		return os.ErrPermission
	}
	oldRel := cleanRelPath(oldpath)
	newRel := cleanRelPath(newpath)
	if oldRel == "" || newRel == "" {
		return os.ErrInvalid
	}
	if oldRel == newRel {
		return nil
	}

	fs.mu.RLock()
	entry, isFile := fs.files[oldRel]
	_, isDir := fs.dirs[oldRel]
	var dirChildren []client.FileEntry
	if isDir {
		prefix := oldRel + "/"
		for p, f := range fs.files {
			if strings.HasPrefix(p, prefix) {
				dirChildren = append(dirChildren, f)
			}
		}
	}
	fs.mu.RUnlock()

	if isFile {
		data, err := fs.readAllBytes(entry)
		if err != nil {
			return err
		}
		res, err := fs.api.WriteBytes(context.Background(), fs.driveID, newRel, data, 0)
		if err != nil {
			return err
		}
		if _, err := fs.api.DeleteFile(context.Background(), fs.driveID, entry.DocumentID); err != nil {
			// Refresh so local cache matches server truth if delete failed
			_ = fs.Refresh(context.Background())
			return err
		}

		fs.mu.Lock()
		delete(fs.files, oldRel)
		fs.files[newRel] = res.File
		fs.ensureParentDirsLocked(newRel)
		fs.mu.Unlock()
		return nil
	}

	if isDir {
		if strings.HasPrefix(newRel, oldRel+"/") {
			return os.ErrInvalid
		}
		prefix := oldRel + "/"
		for _, child := range dirChildren {
			childRel := cleanRelPath(child.Path)
			targetRel := newRel + "/" + strings.TrimPrefix(childRel, prefix)
			data, err := fs.readAllBytes(child)
			if err != nil {
				return err
			}
			res, err := fs.api.WriteBytes(context.Background(), fs.driveID, targetRel, data, 0)
			if err != nil {
				return err
			}
			if _, err := fs.api.DeleteFile(context.Background(), fs.driveID, child.DocumentID); err != nil {
				_ = fs.Refresh(context.Background())
				return err
			}
			fs.mu.Lock()
			delete(fs.files, childRel)
			fs.files[targetRel] = res.File
			fs.ensureParentDirsLocked(targetRel)
			fs.mu.Unlock()
		}

		fs.mu.Lock()
		delete(fs.dirs, oldRel)
		fs.dirs[newRel] = time.Now()
		fs.ensureParentDirsLocked(newRel)
		for d := range fs.dirs {
			if strings.HasPrefix(d, prefix) {
				moved := newRel + "/" + strings.TrimPrefix(d, prefix)
				fs.dirs[moved] = fs.dirs[d]
				delete(fs.dirs, d)
			}
		}
		fs.mu.Unlock()
		return nil
	}

	return os.ErrNotExist
}

func (fs *OpenDriveFS) Remove(filename string) error {
	if fs.readOnly {
		return os.ErrPermission
	}
	rel := cleanRelPath(filename)

	fs.mu.Lock()
	entry, isFile := fs.files[rel]
	if isFile {
		delete(fs.files, rel)
		fs.mu.Unlock()
		if _, err := fs.api.DeleteFile(context.Background(), fs.driveID, entry.DocumentID); err != nil {
			_ = fs.Refresh(context.Background())
			return err
		}
		return nil
	}
	if _, isDir := fs.dirs[rel]; isDir && rel != "" {
		prefix := rel + "/"
		for p := range fs.files {
			if strings.HasPrefix(p, prefix) {
				fs.mu.Unlock()
				return os.ErrInvalid
			}
		}
		for d := range fs.dirs {
			if strings.HasPrefix(d, prefix) {
				fs.mu.Unlock()
				return os.ErrInvalid
			}
		}
		delete(fs.dirs, rel)
		fs.mu.Unlock()
		return nil
	}
	fs.mu.Unlock()
	return os.ErrNotExist
}

// RemoveAll removes a file or recursively soft-deletes all files inside a directory.
func (fs *OpenDriveFS) RemoveAll(filename string) error {
	if fs.readOnly {
		return os.ErrPermission
	}
	rel := cleanRelPath(filename)
	if rel == "" {
		return os.ErrPermission
	}

	fs.mu.RLock()
	if _, isFile := fs.files[rel]; isFile {
		fs.mu.RUnlock()
		return fs.Remove(rel)
	}
	_, isDir := fs.dirs[rel]
	prefix := rel + "/"
	var toDelete []client.FileEntry
	for p, f := range fs.files {
		if strings.HasPrefix(p, prefix) {
			toDelete = append(toDelete, f)
		}
	}
	fs.mu.RUnlock()

	if !isDir && len(toDelete) == 0 {
		return os.ErrNotExist
	}

	for _, f := range toDelete {
		if _, err := fs.api.DeleteFile(context.Background(), fs.driveID, f.DocumentID); err != nil {
			_ = fs.Refresh(context.Background())
			return err
		}
		fs.mu.Lock()
		delete(fs.files, cleanRelPath(f.Path))
		fs.mu.Unlock()
	}

	fs.mu.Lock()
	delete(fs.dirs, rel)
	for d := range fs.dirs {
		if strings.HasPrefix(d, prefix) {
			delete(fs.dirs, d)
		}
	}
	fs.mu.Unlock()
	return nil
}

func (fs *OpenDriveFS) Join(elem ...string) string {
	return path.Join(elem...)
}

func (fs *OpenDriveFS) TempFile(dir, prefix string) (billy.File, error) {
	name := path.Join(dir, fmt.Sprintf("%s-%d.tmp", prefix, time.Now().UnixNano()))
	return fs.Create(name)
}

func (fs *OpenDriveFS) ReadDir(dirPath string) ([]os.FileInfo, error) {
	rel := cleanRelPath(dirPath)
	fs.mu.RLock()
	defer fs.mu.RUnlock()

	if _, ok := fs.dirs[rel]; !ok {
		return nil, os.ErrNotExist
	}

	seenDirs := make(map[string]os.FileInfo)
	var out []os.FileInfo

	for fPath, entry := range fs.files {
		parent := path.Dir(fPath)
		if parent == "." {
			parent = ""
		}
		if parent == rel {
			out = append(out, fileInfoFromEntry(entry))
			continue
		}
		if rel == "" || strings.HasPrefix(fPath, rel+"/") {
			rest := fPath
			if rel != "" {
				rest = strings.TrimPrefix(fPath, rel+"/")
			}
			if idx := strings.IndexByte(rest, '/'); idx > 0 {
				sub := rest[:idx]
				if _, ok := seenDirs[sub]; !ok {
					seenDirs[sub] = &odFileInfo{name: sub, mode: os.ModeDir | 0o755, modTime: time.Now(), isDir: true}
				}
			}
		}
	}

	for dPath, ts := range fs.dirs {
		if dPath == "" || dPath == rel {
			continue
		}
		parent := path.Dir(dPath)
		if parent == "." {
			parent = ""
		}
		if parent == rel {
			sub := path.Base(dPath)
			if _, ok := seenDirs[sub]; !ok {
				seenDirs[sub] = &odFileInfo{name: sub, mode: os.ModeDir | 0o755, modTime: ts, isDir: true}
			}
		}
	}

	for _, d := range seenDirs {
		out = append(out, d)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name() < out[j].Name() })
	return out, nil
}

func (fs *OpenDriveFS) MkdirAll(filename string, perm os.FileMode) error {
	if fs.readOnly {
		return os.ErrPermission
	}
	rel := cleanRelPath(filename)
	fs.mu.Lock()
	defer fs.mu.Unlock()
	if rel != "" {
		fs.dirs[rel] = time.Now()
		fs.ensureParentDirsLocked(rel)
	}
	return nil
}

func (fs *OpenDriveFS) Lstat(filename string) (os.FileInfo, error) {
	return fs.Stat(filename)
}

func (fs *OpenDriveFS) Symlink(target, link string) error {
	return errors.New("symlinks are not supported on OpenDrive mounts")
}

func (fs *OpenDriveFS) Readlink(link string) (string, error) {
	return "", os.ErrInvalid
}

func (fs *OpenDriveFS) Chroot(p string) (billy.Filesystem, error) {
	return fs, nil
}

func (fs *OpenDriveFS) Root() string {
	return "/"
}

// ---------------------------------------------------------------------------
// File Handle (lazy chunked reads + optimistic revision write-back on Close)
// ---------------------------------------------------------------------------

type odFileHandle struct {
	fs          *OpenDriveFS
	relPath     string
	flag        int
	exists      bool
	entry       client.FileEntry
	expectedRev int
	offset      int64
	writeMode   bool
	writeBuf    []byte
	dirty       bool
	closed      bool
	mu          sync.Mutex
}

func (h *odFileHandle) Name() string {
	return h.relPath
}

func (h *odFileHandle) Read(p []byte) (int, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	n, err := h.readAtLocked(p, h.offset)
	h.offset += int64(n)
	return n, err
}

func (h *odFileHandle) ReadAt(p []byte, off int64) (int, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.readAtLocked(p, off)
}

func (h *odFileHandle) readAtLocked(p []byte, off int64) (int, error) {
	if h.writeMode {
		if off >= int64(len(h.writeBuf)) {
			return 0, io.EOF
		}
		n := copy(p, h.writeBuf[off:])
		return n, nil
	}
	if !h.exists {
		return 0, io.EOF
	}
	return h.fs.readRangeCached(h.entry, off, p)
}

const maxMountWriteBytes int64 = 512 * 1024 * 1024 // 512 MiB in-memory safety cap for mount writes

func (h *odFileHandle) Write(p []byte) (int, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.writeMode {
		return 0, os.ErrPermission
	}
	if h.offset < 0 {
		return 0, os.ErrInvalid
	}
	end64 := h.offset + int64(len(p))
	if end64 < h.offset || end64 > maxMountWriteBytes {
		return 0, os.ErrInvalid
	}
	end := int(end64)
	if end > len(h.writeBuf) {
		grown := make([]byte, end)
		copy(grown, h.writeBuf)
		h.writeBuf = grown
	}
	copy(h.writeBuf[h.offset:], p)
	h.offset = end64
	h.dirty = true
	return len(p), nil
}

func (h *odFileHandle) Seek(offset int64, whence int) (int64, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	var size int64
	if h.writeMode {
		size = int64(len(h.writeBuf))
	} else {
		size = h.entry.SizeBytes
	}
	var next int64
	switch whence {
	case io.SeekStart:
		next = offset
	case io.SeekCurrent:
		next = h.offset + offset
	case io.SeekEnd:
		next = size + offset
	default:
		return 0, os.ErrInvalid
	}
	if next < 0 {
		return 0, os.ErrInvalid
	}
	h.offset = next
	return next, nil
}

func (h *odFileHandle) Truncate(size int64) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.writeMode {
		return os.ErrPermission
	}
	if size < 0 || size > maxMountWriteBytes {
		return os.ErrInvalid
	}
	if size < int64(len(h.writeBuf)) {
		h.writeBuf = h.writeBuf[:size]
	} else if size > int64(len(h.writeBuf)) {
		grown := make([]byte, size)
		copy(grown, h.writeBuf)
		h.writeBuf = grown
	}
	h.dirty = true
	return nil
}

func (h *odFileHandle) Lock() error   { return nil }
func (h *odFileHandle) Unlock() error { return nil }

func (h *odFileHandle) Close() error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil
	}
	h.closed = true

	if !h.dirty {
		return nil
	}
	res, err := h.fs.api.WriteBytes(context.Background(), h.fs.driveID, h.relPath, h.writeBuf, h.expectedRev)
	if err != nil {
		// On 409 stale_version, the server has preserved a conflict copy; refresh metadata
		_ = h.fs.Refresh(context.Background())
		return err
	}
	h.fs.mu.Lock()
	h.fs.files[h.relPath] = res.File
	h.fs.ensureParentDirsLocked(h.relPath)
	h.fs.mu.Unlock()
	return nil
}

// ---------------------------------------------------------------------------
// os.FileInfo wrapper
// ---------------------------------------------------------------------------

type odFileInfo struct {
	name    string
	size    int64
	mode    os.FileMode
	modTime time.Time
	isDir   bool
}

func fileInfoFromEntry(e client.FileEntry) os.FileInfo {
	t, err := time.Parse(time.RFC3339, e.UpdatedAt)
	if err != nil {
		t = time.Now()
	}
	return &odFileInfo{
		name:    path.Base(e.Path),
		size:    e.SizeBytes,
		mode:    0o644,
		modTime: t,
		isDir:   false,
	}
}

func (i *odFileInfo) Name() string       { return i.name }
func (i *odFileInfo) Size() int64        { return i.size }
func (i *odFileInfo) Mode() os.FileMode  { return i.mode }
func (i *odFileInfo) ModTime() time.Time { return i.modTime }
func (i *odFileInfo) IsDir() bool        { return i.isDir }
func (i *odFileInfo) Sys() any           { return nil }

var _ = bytes.NewReader
