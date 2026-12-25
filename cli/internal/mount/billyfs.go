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
	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
)

const defaultFlushDelay = 250 * time.Millisecond

// dirtyEntry buffers coalesced in-memory mutations for a single cloud path so
// stateless NFSv3 chunk writes (CREATE + many WRITE RPCs) merge into one clean
// serialized upload instead of racing on expected_revision.
//
// Lock ordering: de.flushMu -> fs.mu -> de.mu (and handle.mu -> fs.mu -> de.mu).
type dirtyEntry struct {
	mu      sync.Mutex // protects all mutable fields below
	flushMu sync.Mutex // serializes network flushes for this path

	data           []byte
	modTime        time.Time
	version        uint64
	flushedVersion uint64
	dirty          bool
	deleted        bool
	baseRev        int
	activeHandles  int
	timer          *time.Timer
	retryDelay     time.Duration // backoff after a transient flush failure
}

const maxFlushRetryDelay = 30 * time.Second

// isStaleVersion reports a 409 stale_version: the server rejected the write
// because the file changed since baseRev and saved the incoming bytes as a
// conflict copy, so the local edit is preserved server-side.
func isStaleVersion(err error) (*client.APIError, bool) {
	var apiErr *client.APIError
	if errors.As(err, &apiErr) && apiErr.Status == 409 && apiErr.Code == "stale_version" {
		return apiErr, true
	}
	return nil, false
}

// isRetryableFlushError reports failures worth retrying later: network
// errors, rate limiting and server errors. Other 4xx (read-only token,
// protected file, quota) will not succeed on retry.
func isRetryableFlushError(err error) bool {
	var apiErr *client.APIError
	if errors.As(err, &apiErr) {
		return apiErr.Status == 429 || apiErr.Status >= 500
	}
	return !errors.Is(err, context.Canceled)
}

// OpenDriveFS implements billy.Filesystem (and billy.Change) backed by the
// OpenDrive HTTP API, lazy chunked R2 byte-range streaming, RAM-only handling
// of OS metadata junk files, and coalesced debounced write-back.
type OpenDriveFS struct {
	api        *client.Client
	driveID    string
	readOnly   bool
	cache      *ChunkCache
	flushDelay time.Duration // default 250ms; configurable for fast unit tests

	treeMu        sync.Mutex // serialize directory mutations with tree refreshes
	remoteDirs    bool
	mu            sync.RWMutex
	files         map[string]client.FileEntry
	dirs          map[string]time.Time
	localMeta     map[string][]byte
	localMetaTime map[string]time.Time
	localMetaDirs map[string]time.Time
	dirtyFiles    map[string]*dirtyEntry
	latestSeq     int64
	closed        bool
	stopCh        chan struct{}
	pollCancel    context.CancelFunc
	pollDone      chan struct{}
	flushWG       sync.WaitGroup
}

var (
	_ billy.Filesystem = (*OpenDriveFS)(nil)
	_ billy.Change     = (*OpenDriveFS)(nil)
	_ billy.File       = (*odFileHandle)(nil)
	_ billy.File       = (*localMetaFileHandle)(nil)
)

// isLocalOnlyMeta reports whether rel is an OS-generated transient metadata path
// (macOS AppleDouble ._*, .DS_Store, .localized, .Trashes, .Spotlight-V100,
// .fseventsd, .TemporaryItems) that should live purely in RAM without ever
// hitting the OpenDrive API or cluttering the cloud drive.
func isLocalOnlyMeta(rel string) bool {
	if rel == "" {
		return false
	}
	base := path.Base(rel)
	if strings.HasPrefix(base, "._") || base == ".DS_Store" || base == ".localized" {
		return true
	}
	top := rel
	if idx := strings.IndexByte(rel, '/'); idx >= 0 {
		top = rel[:idx]
	}
	switch top {
	case ".Trashes", ".Spotlight-V100", ".fseventsd", ".TemporaryItems":
		return true
	}
	return false
}

func NewOpenDriveFS(api *client.Client, driveID string, readOnly bool, cache *ChunkCache) (*OpenDriveFS, error) {
	pollCtx, pollCancel := context.WithCancel(context.Background())
	fs := &OpenDriveFS{
		api:           api,
		driveID:       driveID,
		readOnly:      readOnly,
		cache:         cache,
		flushDelay:    defaultFlushDelay,
		files:         make(map[string]client.FileEntry),
		dirs:          map[string]time.Time{"": time.Now()},
		localMeta:     make(map[string][]byte),
		localMetaTime: make(map[string]time.Time),
		localMetaDirs: make(map[string]time.Time),
		dirtyFiles:    make(map[string]*dirtyEntry),
		stopCh:        make(chan struct{}),
		pollCancel:    pollCancel,
		pollDone:      make(chan struct{}),
	}
	if err := fs.Refresh(context.Background()); err != nil {
		pollCancel()
		close(fs.pollDone)
		return nil, err
	}
	go fs.pollEventsLoop(pollCtx)
	return fs, nil
}

func (fs *OpenDriveFS) getFlushDelayLocked() time.Duration {
	if fs.flushDelay > 0 {
		return fs.flushDelay
	}
	return defaultFlushDelay
}

func (fs *OpenDriveFS) getDirtyEntry(rel string) *dirtyEntry {
	fs.mu.RLock()
	de := fs.dirtyFiles[rel]
	fs.mu.RUnlock()
	return de
}

// FlushAll synchronously flushes every pending dirty write buffer to the API.
func (fs *OpenDriveFS) FlushAll(ctx context.Context) error {
	type target struct {
		rel string
		de  *dirtyEntry
	}
	fs.mu.RLock()
	targets := make([]target, 0, len(fs.dirtyFiles))
	for rel, de := range fs.dirtyFiles {
		targets = append(targets, target{rel: rel, de: de})
	}
	fs.mu.RUnlock()

	var errs []error
	for _, t := range targets {
		t.de.mu.Lock()
		if t.de.timer != nil {
			t.de.timer.Stop()
			t.de.timer = nil
		}
		t.de.mu.Unlock()
		if err := fs.flushDirtyEntry(ctx, t.rel, t.de, true); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (fs *OpenDriveFS) Close() {
	fs.mu.Lock()
	if fs.closed {
		fs.mu.Unlock()
		return
	}
	fs.closed = true
	for _, de := range fs.dirtyFiles {
		de.mu.Lock()
		if de.timer != nil {
			de.timer.Stop()
			de.timer = nil
		}
		de.mu.Unlock()
	}
	fs.mu.Unlock()

	select {
	case <-fs.stopCh:
	default:
		close(fs.stopCh)
	}
	if fs.pollCancel != nil {
		fs.pollCancel()
	}

	flushCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = fs.FlushAll(flushCtx)

	fs.flushWG.Wait()
	<-fs.pollDone
}

// scheduleFlushLocked arms or resets the per-path debounce timer.
// Caller MUST hold both fs.mu and de.mu.
func (fs *OpenDriveFS) scheduleFlushLocked(rel string, de *dirtyEntry) {
	if fs.closed || de.deleted || !de.dirty {
		return
	}
	fs.armFlushTimerLocked(rel, de, fs.getFlushDelayLocked())
}

// armFlushTimerLocked (re)starts the debounce/retry timer for rel.
// Caller MUST hold both fs.mu and de.mu.
func (fs *OpenDriveFS) armFlushTimerLocked(rel string, de *dirtyEntry, delay time.Duration) {
	if fs.closed || de.deleted || !de.dirty {
		return
	}
	if de.timer != nil {
		de.timer.Stop()
	}
	de.timer = time.AfterFunc(delay, func() {
		fs.mu.Lock()
		if fs.closed {
			fs.mu.Unlock()
			return
		}
		fs.flushWG.Add(1)
		fs.mu.Unlock()
		defer fs.flushWG.Done()
		_ = fs.flushDirtyEntry(context.Background(), rel, de, false)
	})
}

func (fs *OpenDriveFS) flushDirtyEntry(ctx context.Context, rel string, de *dirtyEntry, forceLoop bool) error {
	de.flushMu.Lock()
	defer de.flushMu.Unlock()

	for {
		fs.mu.RLock()
		de.mu.Lock()
		if de.deleted || !de.dirty {
			de.mu.Unlock()
			fs.mu.RUnlock()
			return nil
		}
		snap := make([]byte, len(de.data))
		copy(snap, de.data)
		snapVersion := de.version
		// Always send the revision the local edit was based on. Raising it to
		// the latest server revision would make the server accept the upload
		// and silently overwrite a concurrent edit instead of merging it or
		// saving a conflict copy.
		expectedRev := de.baseRev
		de.mu.Unlock()
		fs.mu.RUnlock()

		res, err := fs.api.WriteBytes(ctx, fs.driveID, rel, snap, expectedRev)
		if err != nil {
			if apiErr, stale := isStaleVersion(err); stale {
				fs.resolveStaleFlush(ctx, rel, de, snapVersion, apiErr)
				return nil
			}
			_ = fs.Refresh(ctx)
			if isRetryableFlushError(err) {
				fs.scheduleRetry(rel, de)
			}
			return err
		}

		fs.mu.Lock()
		de.mu.Lock()
		if de.deleted {
			de.mu.Unlock()
			fs.mu.Unlock()
			return nil
		}
		de.baseRev = res.File.Revision
		de.flushedVersion = snapVersion
		de.retryDelay = 0

		updated := res.File
		if de.version == snapVersion {
			de.dirty = false
			fs.files[rel] = updated
			fs.ensureParentDirsLocked(rel)
			if de.activeHandles == 0 && fs.dirtyFiles[rel] == de {
				if de.timer != nil {
					de.timer.Stop()
					de.timer = nil
				}
				delete(fs.dirtyFiles, rel)
			}
			de.mu.Unlock()
			fs.mu.Unlock()
			return nil
		}

		// Newer writes arrived while the upload was in flight: adopt the new
		// server DocumentID/Revision, but keep local dirty size and timestamp.
		updated.SizeBytes = int64(len(de.data))
		updated.UpdatedAt = de.modTime.UTC().Format(time.RFC3339)
		fs.files[rel] = updated
		fs.ensureParentDirsLocked(rel)
		stillDirty := de.dirty
		de.mu.Unlock()
		fs.mu.Unlock()

		if !forceLoop || !stillDirty {
			return nil
		}
	}
}

// resolveStaleFlush handles a 409 stale_version. The server has already saved
// the uploaded bytes as a conflict copy, so re-uploading would only mint
// another copy on every retry. Mark the buffered edit as saved (if nothing
// newer was written meanwhile), adopt the server's current revision as the
// base for any further writes, and reload the listing so the conflict copy
// and the teammate's version both show up.
func (fs *OpenDriveFS) resolveStaleFlush(ctx context.Context, rel string, de *dirtyEntry, snapVersion uint64, apiErr *client.APIError) {
	currentRev := 0
	if v, ok := apiErr.Raw["current_revision"].(float64); ok {
		currentRev = int(v)
	}
	conflictPath, _ := apiErr.Raw["conflict_path"].(string)
	fmt.Fprintf(os.Stderr, "opendrive mount: '%s' was changed by someone else; your version was saved as '%s'\n", rel, conflictPath)

	fs.mu.Lock()
	de.mu.Lock()
	if currentRev > de.baseRev {
		de.baseRev = currentRev
	}
	de.retryDelay = 0
	if de.version == snapVersion {
		de.dirty = false
		de.flushedVersion = snapVersion
		if de.timer != nil {
			de.timer.Stop()
			de.timer = nil
		}
		if de.activeHandles == 0 && fs.dirtyFiles[rel] == de {
			delete(fs.dirtyFiles, rel)
		}
	}
	de.mu.Unlock()
	fs.mu.Unlock()
	_ = fs.Refresh(ctx)
}

// scheduleRetry re-arms the flush timer with exponential backoff after a
// transient failure, so a buffered edit is not left only in RAM.
func (fs *OpenDriveFS) scheduleRetry(rel string, de *dirtyEntry) {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	de.mu.Lock()
	defer de.mu.Unlock()
	if de.retryDelay == 0 {
		de.retryDelay = fs.getFlushDelayLocked()
	} else {
		de.retryDelay *= 2
	}
	if de.retryDelay > maxFlushRetryDelay {
		de.retryDelay = maxFlushRetryDelay
	}
	fs.armFlushTimerLocked(rel, de, de.retryDelay)
}

func (fs *OpenDriveFS) Refresh(ctx context.Context) error {
	fs.treeMu.Lock()
	defer fs.treeMu.Unlock()
	// Capture the watermark before listing: a change during pagination
	// must still be observed by the next poll.
	_, seq, _ := fs.api.ListEvents(ctx, fs.driveID, 0)
	allFiles, folders, err := fs.api.ListTree(ctx, fs.driveID, false)
	if err != nil {
		return err
	}
	fs.mu.Lock()
	defer fs.mu.Unlock()
	fs.files = make(map[string]client.FileEntry, len(allFiles))
	fs.remoteDirs = folders != nil
	if fs.remoteDirs {
		fs.dirs = map[string]time.Time{"": time.Now()}
		for _, dir := range folders {
			rel := cleanRelPath(dir.Path)
			if rel == "" || isLocalOnlyMeta(rel) {
				continue
			}
			ts, err := time.Parse(time.RFC3339, dir.CreatedAt)
			if err != nil {
				ts = time.Now()
			}
			fs.dirs[rel] = ts
			fs.ensureParentDirsLocked(rel)
		}
	}
	for _, f := range allFiles {
		norm := cleanRelPath(f.Path)
		fs.files[norm] = f
		fs.ensureParentDirsLocked(norm)
	}
	// Preserve locally dirty files that haven't finished flushing yet.
	for rel, de := range fs.dirtyFiles {
		de.mu.Lock()
		if !de.deleted && de.dirty {
			entry, exists := fs.files[rel]
			if !exists {
				entry = client.FileEntry{
					Path:     rel,
					Filename: path.Base(rel),
					Revision: de.baseRev,
				}
			}
			// Keep de.baseRev as the revision the local edit started from;
			// see flushDirtyEntry.
			entry.SizeBytes = int64(len(de.data))
			entry.UpdatedAt = de.modTime.UTC().Format(time.RFC3339)
			fs.files[rel] = entry
			fs.ensureParentDirsLocked(rel)
		}
		de.mu.Unlock()
	}
	if seq > fs.latestSeq {
		fs.latestSeq = seq
	}
	return nil
}

const maxDeltaSyncEvents = 20

func (fs *OpenDriveFS) pollEventsLoop(ctx context.Context) {
	defer close(fs.pollDone)
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-fs.stopCh:
			return
		case <-ctx.Done():
			return
		case <-ticker.C:
			_ = fs.SyncEvents(ctx)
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
		if ev.Type == "snapshot.restored" || strings.HasPrefix(ev.Type, "folder.") {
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
			patched := *entry
			if de, ok := fs.dirtyFiles[rel]; ok {
				de.mu.Lock()
				if !de.deleted && de.dirty {
					patched.SizeBytes = int64(len(de.data))
					patched.UpdatedAt = de.modTime.UTC().Format(time.RFC3339)
				}
				de.mu.Unlock()
			}
			fs.files[rel] = patched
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
		if de, ok := fs.dirtyFiles[rel]; ok {
			de.mu.Lock()
			isDirty := !de.deleted && de.dirty
			de.mu.Unlock()
			if isDirty {
				return
			}
		}
		if _, ok := fs.files[rel]; ok {
			delete(fs.files, rel)
			removed = true
		}
	}
	if !removed && docID != "" {
		for p, existing := range fs.files {
			if existing.DocumentID == docID {
				if de, ok := fs.dirtyFiles[p]; ok {
					de.mu.Lock()
					isDirty := !de.deleted && de.dirty
					de.mu.Unlock()
					if isDirty {
						return
					}
				}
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

func (fs *OpenDriveFS) ensureLocalMetaParentDirsLocked(rel string) {
	dir := path.Dir(rel)
	for dir != "." && dir != "/" && dir != "" {
		if isLocalOnlyMeta(dir) {
			if _, ok := fs.localMetaDirs[dir]; !ok {
				fs.localMetaDirs[dir] = time.Now()
			}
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

	// Serve OS metadata junk files purely from local RAM without touching the API.
	if isLocalOnlyMeta(rel) {
		return fs.openLocalMetaFile(rel, flag, isWrite)
	}

	if !isWrite {
		fs.mu.Lock()
		if _, isDir := fs.dirs[rel]; isDir {
			fs.mu.Unlock()
			return nil, os.ErrInvalid
		}
		if de, ok := fs.dirtyFiles[rel]; ok {
			de.mu.Lock()
			if !de.deleted {
				de.activeHandles++
				entry := fs.files[rel]
				de.mu.Unlock()
				fs.mu.Unlock()
				return &odFileHandle{
					fs:         fs,
					relPath:    rel,
					flag:       flag,
					exists:     true,
					entry:      entry,
					dirtyEntry: de,
				}, nil
			}
			de.mu.Unlock()
		}
		entry, exists := fs.files[rel]
		fs.mu.Unlock()
		if !exists {
			return nil, os.ErrNotExist
		}
		return &odFileHandle{
			fs:      fs,
			relPath: rel,
			flag:    flag,
			exists:  true,
			entry:   entry,
		}, nil
	}

	// Write path: check fs.dirtyFiles[rel] FIRST before hydrating from network!
	fs.mu.Lock()
	if _, isDir := fs.dirs[rel]; isDir {
		fs.mu.Unlock()
		return nil, os.ErrInvalid
	}

	if de, ok := fs.dirtyFiles[rel]; ok {
		de.mu.Lock()
		if !de.deleted {
			now := time.Now()
			mutated := false
			if flag&os.O_TRUNC != 0 {
				de.data = []byte{}
				de.modTime = now
				de.version++
				de.dirty = true
				mutated = true
				if f, ok := fs.files[rel]; ok {
					f.SizeBytes = 0
					f.UpdatedAt = now.UTC().Format(time.RFC3339)
					fs.files[rel] = f
				}
			}
			var off int64
			if flag&os.O_APPEND != 0 {
				off = int64(len(de.data))
			}
			de.activeHandles++
			entry := fs.files[rel]
			de.mu.Unlock()
			fs.mu.Unlock()
			return &odFileHandle{
				fs:         fs,
				relPath:    rel,
				flag:       flag,
				exists:     true,
				entry:      entry,
				offset:     off,
				writeMode:  true,
				dirtyEntry: de,
				mutated:    mutated,
			}, nil
		}
		de.mu.Unlock()
	}

	entry, exists := fs.files[rel]
	if !exists && flag&os.O_CREATE == 0 {
		fs.mu.Unlock()
		return nil, os.ErrNotExist
	}

	// Fast path when no network hydration is needed (new file, O_TRUNC, or 0-byte existing file).
	if !exists || flag&os.O_TRUNC != 0 || entry.SizeBytes == 0 {
		now := time.Now()
		mutated := !exists || flag&os.O_TRUNC != 0
		de := &dirtyEntry{
			data:          []byte{},
			modTime:       now,
			baseRev:       entry.Revision,
			activeHandles: 1,
		}
		if mutated {
			de.version = 1
			de.dirty = true
		}
		fs.dirtyFiles[rel] = de
		if !exists {
			entry = client.FileEntry{
				Path:      rel,
				Filename:  path.Base(rel),
				SizeBytes: 0,
				Revision:  0,
				UpdatedAt: now.UTC().Format(time.RFC3339),
			}
			fs.files[rel] = entry
			fs.ensureParentDirsLocked(rel)
		} else if flag&os.O_TRUNC != 0 {
			entry.SizeBytes = 0
			entry.UpdatedAt = now.UTC().Format(time.RFC3339)
			fs.files[rel] = entry
		}
		fs.mu.Unlock()
		return &odFileHandle{
			fs:         fs,
			relPath:    rel,
			flag:       flag,
			exists:     true,
			entry:      entry,
			writeMode:  true,
			dirtyEntry: de,
			mutated:    mutated,
		}, nil
	}
	fs.mu.Unlock()

	// Hydrate existing non-empty cloud file outside fs.mu.
	data, err := fs.readAllBytes(entry)
	if err != nil {
		return nil, err
	}

	fs.mu.Lock()
	if de, ok := fs.dirtyFiles[rel]; ok {
		de.mu.Lock()
		if !de.deleted {
			var off int64
			if flag&os.O_APPEND != 0 {
				off = int64(len(de.data))
			}
			de.activeHandles++
			latestEntry := fs.files[rel]
			de.mu.Unlock()
			fs.mu.Unlock()
			return &odFileHandle{
				fs:         fs,
				relPath:    rel,
				flag:       flag,
				exists:     true,
				entry:      latestEntry,
				offset:     off,
				writeMode:  true,
				dirtyEntry: de,
			}, nil
		}
		de.mu.Unlock()
	}

	now := time.Now()
	if latest, ok := fs.files[rel]; ok {
		entry = latest
	}
	de := &dirtyEntry{
		data:          data,
		modTime:       now,
		baseRev:       entry.Revision,
		activeHandles: 1,
	}
	fs.dirtyFiles[rel] = de
	var off int64
	if flag&os.O_APPEND != 0 {
		off = int64(len(data))
	}
	fs.mu.Unlock()

	return &odFileHandle{
		fs:         fs,
		relPath:    rel,
		flag:       flag,
		exists:     true,
		entry:      entry,
		offset:     off,
		writeMode:  true,
		dirtyEntry: de,
	}, nil
}

func (fs *OpenDriveFS) openLocalMetaFile(rel string, flag int, isWrite bool) (billy.File, error) {
	fs.mu.Lock()
	defer fs.mu.Unlock()

	if _, isDir := fs.localMetaDirs[rel]; isDir {
		return nil, os.ErrInvalid
	}
	data, exists := fs.localMeta[rel]
	if !exists && flag&os.O_CREATE == 0 {
		return nil, os.ErrNotExist
	}
	var off int64
	if isWrite {
		if !exists || flag&os.O_TRUNC != 0 {
			fs.localMeta[rel] = []byte{}
			fs.localMetaTime[rel] = time.Now()
			fs.ensureLocalMetaParentDirsLocked(rel)
			data = fs.localMeta[rel]
		}
		if flag&os.O_APPEND != 0 {
			off = int64(len(data))
		}
	}
	return &localMetaFileHandle{
		fs:        fs,
		relPath:   rel,
		offset:    off,
		writeMode: isWrite,
	}, nil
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

	if isLocalOnlyMeta(rel) {
		if data, ok := fs.localMeta[rel]; ok {
			ts := fs.localMetaTime[rel]
			if ts.IsZero() {
				ts = time.Now()
			}
			return &odFileInfo{
				name:    path.Base(rel),
				size:    int64(len(data)),
				mode:    0o644,
				modTime: ts,
				isDir:   false,
			}, nil
		}
		if ts, ok := fs.localMetaDirs[rel]; ok {
			return &odFileInfo{
				name:    path.Base(rel),
				size:    0,
				mode:    os.ModeDir | 0o755,
				modTime: ts,
				isDir:   true,
			}, nil
		}
		return nil, os.ErrNotExist
	}

	if de, ok := fs.dirtyFiles[rel]; ok {
		de.mu.Lock()
		if !de.deleted {
			size := int64(len(de.data))
			modTime := de.modTime
			de.mu.Unlock()
			return &odFileInfo{
				name:    path.Base(rel),
				size:    size,
				mode:    0o644,
				modTime: modTime,
				isDir:   false,
			}, nil
		}
		de.mu.Unlock()
	}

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

	oldLocal := isLocalOnlyMeta(oldRel)
	newLocal := isLocalOnlyMeta(newRel)

	// Pure RAM rename between local-only OS metadata paths.
	if oldLocal && newLocal {
		fs.mu.Lock()
		defer fs.mu.Unlock()
		if data, ok := fs.localMeta[oldRel]; ok {
			ts := fs.localMetaTime[oldRel]
			delete(fs.localMeta, oldRel)
			delete(fs.localMetaTime, oldRel)
			fs.localMeta[newRel] = data
			fs.localMetaTime[newRel] = ts
			fs.ensureLocalMetaParentDirsLocked(newRel)
			return nil
		}
		if ts, ok := fs.localMetaDirs[oldRel]; ok {
			if strings.HasPrefix(newRel, oldRel+"/") {
				return os.ErrInvalid
			}
			prefix := oldRel + "/"
			delete(fs.localMetaDirs, oldRel)
			fs.localMetaDirs[newRel] = ts
			fs.ensureLocalMetaParentDirsLocked(newRel)
			for p, data := range fs.localMeta {
				if strings.HasPrefix(p, prefix) {
					moved := newRel + "/" + strings.TrimPrefix(p, prefix)
					fs.localMeta[moved] = data
					fs.localMetaTime[moved] = fs.localMetaTime[p]
					delete(fs.localMeta, p)
					delete(fs.localMetaTime, p)
				}
			}
			for d, dts := range fs.localMetaDirs {
				if strings.HasPrefix(d, prefix) {
					moved := newRel + "/" + strings.TrimPrefix(d, prefix)
					fs.localMetaDirs[moved] = dts
					delete(fs.localMetaDirs, d)
				}
			}
			return nil
		}
		return os.ErrNotExist
	}

	// Atomic save pattern: local temp metadata file renamed onto a cloud path.
	if oldLocal && !newLocal {
		fs.mu.Lock()
		data, ok := fs.localMeta[oldRel]
		if !ok {
			fs.mu.Unlock()
			return os.ErrNotExist
		}
		copied := make([]byte, len(data))
		copy(copied, data)
		delete(fs.localMeta, oldRel)
		delete(fs.localMetaTime, oldRel)
		newDE := fs.dirtyFiles[newRel]
		fs.mu.Unlock()

		if newDE != nil {
			newDE.flushMu.Lock()
			defer newDE.flushMu.Unlock()
		}
		res, err := fs.api.WriteBytes(context.Background(), fs.driveID, newRel, copied, 0)
		if err != nil {
			return err
		}
		fs.mu.Lock()
		if newDE != nil {
			newDE.mu.Lock()
			if newDE.timer != nil {
				newDE.timer.Stop()
				newDE.timer = nil
			}
			newDE.deleted = true
			newDE.dirty = false
			newDE.mu.Unlock()
			if fs.dirtyFiles[newRel] == newDE {
				delete(fs.dirtyFiles, newRel)
			}
		}
		fs.files[newRel] = res.File
		fs.ensureParentDirsLocked(newRel)
		fs.mu.Unlock()
		return nil
	}

	// Cloud path renamed into local-only metadata (e.g. .Trashes).
	if !oldLocal && newLocal {
		oldDE := fs.getDirtyEntry(oldRel)
		if oldDE != nil {
			oldDE.flushMu.Lock()
			defer oldDE.flushMu.Unlock()
		}
		fs.mu.RLock()
		entry, isFile := fs.files[oldRel]
		fs.mu.RUnlock()
		if !isFile && oldDE == nil {
			return os.ErrNotExist
		}
		var data []byte
		if oldDE != nil {
			oldDE.mu.Lock()
			if oldDE.timer != nil {
				oldDE.timer.Stop()
				oldDE.timer = nil
			}
			data = make([]byte, len(oldDE.data))
			copy(data, oldDE.data)
			oldDE.mu.Unlock()
		} else {
			var err error
			data, err = fs.readAllBytes(entry)
			if err != nil {
				return err
			}
		}
		if entry.DocumentID != "" {
			if _, err := fs.api.DeleteFile(context.Background(), fs.driveID, entry.DocumentID); err != nil {
				_ = fs.Refresh(context.Background())
				return err
			}
		}
		fs.mu.Lock()
		if oldDE != nil {
			oldDE.mu.Lock()
			oldDE.deleted = true
			oldDE.dirty = false
			oldDE.mu.Unlock()
			if fs.dirtyFiles[oldRel] == oldDE {
				delete(fs.dirtyFiles, oldRel)
			}
		}
		delete(fs.files, oldRel)
		fs.localMeta[newRel] = data
		fs.localMetaTime[newRel] = time.Now()
		fs.ensureLocalMetaParentDirsLocked(newRel)
		fs.mu.Unlock()
		return nil
	}

	// Normal cloud-to-cloud rename.
	oldDE := fs.getDirtyEntry(oldRel)
	if oldDE != nil {
		oldDE.flushMu.Lock()
		defer oldDE.flushMu.Unlock()
	}

	fs.mu.RLock()
	entry, isFile := fs.files[oldRel]
	_, isDir := fs.dirs[oldRel]
	remoteDirs := fs.remoteDirs
	var dirChildren []client.FileEntry
	if isDir && !remoteDirs {
		prefix := oldRel + "/"
		for p, f := range fs.files {
			if strings.HasPrefix(p, prefix) {
				dirChildren = append(dirChildren, f)
			}
		}
	}
	fs.mu.RUnlock()

	if isFile || oldDE != nil {
		var data []byte
		if oldDE != nil {
			oldDE.mu.Lock()
			if oldDE.timer != nil {
				oldDE.timer.Stop()
				oldDE.timer = nil
			}
			data = make([]byte, len(oldDE.data))
			copy(data, oldDE.data)
			oldDE.mu.Unlock()
		} else {
			var err error
			data, err = fs.readAllBytes(entry)
			if err != nil {
				return err
			}
		}
		res, err := fs.api.WriteBytes(context.Background(), fs.driveID, newRel, data, 0)
		if err != nil {
			return err
		}
		// Re-check DocumentID in case an earlier flush populated it.
		fs.mu.RLock()
		if latest, ok := fs.files[oldRel]; ok && latest.DocumentID != "" {
			entry.DocumentID = latest.DocumentID
		}
		fs.mu.RUnlock()
		if entry.DocumentID != "" {
			if _, err := fs.api.DeleteFile(context.Background(), fs.driveID, entry.DocumentID); err != nil {
				_ = fs.Refresh(context.Background())
				return err
			}
		}

		fs.mu.Lock()
		if oldDE != nil {
			oldDE.mu.Lock()
			oldDE.deleted = true
			oldDE.dirty = false
			oldDE.mu.Unlock()
			if fs.dirtyFiles[oldRel] == oldDE {
				delete(fs.dirtyFiles, oldRel)
			}
		}
		if newDE, ok := fs.dirtyFiles[newRel]; ok && newDE != oldDE {
			newDE.mu.Lock()
			if newDE.timer != nil {
				newDE.timer.Stop()
				newDE.timer = nil
			}
			newDE.deleted = true
			newDE.dirty = false
			newDE.mu.Unlock()
			delete(fs.dirtyFiles, newRel)
		}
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
		if remoteDirs {
			return fs.moveFolder(oldRel, newRel)
		}
		prefix := oldRel + "/"
		for _, child := range dirChildren {
			childRel := cleanRelPath(child.Path)
			targetRel := newRel + "/" + strings.TrimPrefix(childRel, prefix)
			childDE := fs.getDirtyEntry(childRel)
			var data []byte
			if childDE != nil {
				childDE.flushMu.Lock()
				childDE.mu.Lock()
				if childDE.timer != nil {
					childDE.timer.Stop()
					childDE.timer = nil
				}
				data = make([]byte, len(childDE.data))
				copy(data, childDE.data)
				childDE.mu.Unlock()
			} else {
				var err error
				data, err = fs.readAllBytes(child)
				if err != nil {
					return err
				}
			}
			res, err := fs.api.WriteBytes(context.Background(), fs.driveID, targetRel, data, 0)
			if err != nil {
				if childDE != nil {
					childDE.flushMu.Unlock()
				}
				return err
			}
			fs.mu.RLock()
			if latest, ok := fs.files[childRel]; ok && latest.DocumentID != "" {
				child.DocumentID = latest.DocumentID
			}
			fs.mu.RUnlock()
			if child.DocumentID != "" {
				if _, err := fs.api.DeleteFile(context.Background(), fs.driveID, child.DocumentID); err != nil {
					if childDE != nil {
						childDE.flushMu.Unlock()
					}
					_ = fs.Refresh(context.Background())
					return err
				}
			}
			fs.mu.Lock()
			if childDE != nil {
				childDE.mu.Lock()
				childDE.deleted = true
				childDE.dirty = false
				childDE.mu.Unlock()
				if fs.dirtyFiles[childRel] == childDE {
					delete(fs.dirtyFiles, childRel)
				}
			}
			delete(fs.files, childRel)
			fs.files[targetRel] = res.File
			fs.ensureParentDirsLocked(targetRel)
			fs.mu.Unlock()
			if childDE != nil {
				childDE.flushMu.Unlock()
			}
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
		for p, data := range fs.localMeta {
			if strings.HasPrefix(p, prefix) {
				moved := newRel + "/" + strings.TrimPrefix(p, prefix)
				fs.localMeta[moved] = data
				fs.localMetaTime[moved] = fs.localMetaTime[p]
				delete(fs.localMeta, p)
				delete(fs.localMetaTime, p)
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

	if isLocalOnlyMeta(rel) {
		fs.mu.Lock()
		defer fs.mu.Unlock()
		if _, ok := fs.localMeta[rel]; ok {
			delete(fs.localMeta, rel)
			delete(fs.localMetaTime, rel)
			return nil
		}
		if _, ok := fs.localMetaDirs[rel]; ok {
			prefix := rel + "/"
			for p := range fs.localMeta {
				if strings.HasPrefix(p, prefix) {
					return os.ErrInvalid
				}
			}
			for d := range fs.localMetaDirs {
				if strings.HasPrefix(d, prefix) {
					return os.ErrInvalid
				}
			}
			delete(fs.localMetaDirs, rel)
			return nil
		}
		return os.ErrNotExist
	}

	de := fs.getDirtyEntry(rel)
	if de != nil {
		de.flushMu.Lock()
		defer de.flushMu.Unlock()
	}

	fs.mu.Lock()
	if de != nil {
		de.mu.Lock()
		if de.timer != nil {
			de.timer.Stop()
			de.timer = nil
		}
		de.deleted = true
		de.dirty = false
		de.mu.Unlock()
		if fs.dirtyFiles[rel] == de {
			delete(fs.dirtyFiles, rel)
		}
	}
	entry, isFile := fs.files[rel]
	if isFile {
		delete(fs.files, rel)
		fs.mu.Unlock()
		if entry.DocumentID != "" {
			if _, err := fs.api.DeleteFile(context.Background(), fs.driveID, entry.DocumentID); err != nil {
				_ = fs.Refresh(context.Background())
				return err
			}
		}
		return nil
	}
	if _, isDir := fs.dirs[rel]; isDir && rel != "" {
		prefix := rel + "/"
		for p := range fs.files {
			if strings.HasPrefix(p, prefix) && !isLocalOnlyMeta(p) {
				fs.mu.Unlock()
				return os.ErrInvalid
			}
		}
		for d := range fs.dirs {
			if strings.HasPrefix(d, prefix) && !isLocalOnlyMeta(d) {
				fs.mu.Unlock()
				return os.ErrInvalid
			}
		}
		if fs.remoteDirs {
			fs.mu.Unlock()
			return fs.removeFolder(rel, false)
		}
		delete(fs.dirs, rel)
		for p := range fs.localMeta {
			if strings.HasPrefix(p, prefix) {
				delete(fs.localMeta, p)
				delete(fs.localMetaTime, p)
			}
		}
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

	if isLocalOnlyMeta(rel) {
		fs.mu.Lock()
		defer fs.mu.Unlock()
		existed := false
		if _, ok := fs.localMeta[rel]; ok {
			delete(fs.localMeta, rel)
			delete(fs.localMetaTime, rel)
			existed = true
		}
		if _, ok := fs.localMetaDirs[rel]; ok {
			delete(fs.localMetaDirs, rel)
			existed = true
		}
		prefix := rel + "/"
		for p := range fs.localMeta {
			if strings.HasPrefix(p, prefix) {
				delete(fs.localMeta, p)
				delete(fs.localMetaTime, p)
				existed = true
			}
		}
		for d := range fs.localMetaDirs {
			if strings.HasPrefix(d, prefix) {
				delete(fs.localMetaDirs, d)
				existed = true
			}
		}
		if !existed {
			return os.ErrNotExist
		}
		return nil
	}

	fs.mu.RLock()
	if _, isFile := fs.files[rel]; isFile {
		fs.mu.RUnlock()
		return fs.Remove(rel)
	}
	if _, isDirty := fs.dirtyFiles[rel]; isDirty {
		fs.mu.RUnlock()
		return fs.Remove(rel)
	}
	_, isDir := fs.dirs[rel]
	prefix := rel + "/"
	var childDirty []struct {
		rel string
		de  *dirtyEntry
	}
	for p, de := range fs.dirtyFiles {
		if strings.HasPrefix(p, prefix) {
			childDirty = append(childDirty, struct {
				rel string
				de  *dirtyEntry
			}{rel: p, de: de})
		}
	}
	fs.mu.RUnlock()

	for _, cd := range childDirty {
		cd.de.flushMu.Lock()
		fs.mu.Lock()
		cd.de.mu.Lock()
		if cd.de.timer != nil {
			cd.de.timer.Stop()
			cd.de.timer = nil
		}
		cd.de.deleted = true
		cd.de.dirty = false
		cd.de.mu.Unlock()
		if fs.dirtyFiles[cd.rel] == cd.de {
			delete(fs.dirtyFiles, cd.rel)
		}
		fs.mu.Unlock()
		cd.de.flushMu.Unlock()
	}

	fs.mu.RLock()
	var toDelete []client.FileEntry
	for p, f := range fs.files {
		if strings.HasPrefix(p, prefix) {
			toDelete = append(toDelete, f)
		}
	}
	fs.mu.RUnlock()

	if !isDir && len(toDelete) == 0 && len(childDirty) == 0 {
		return os.ErrNotExist
	}

	for _, f := range toDelete {
		if f.DocumentID != "" {
			if _, err := fs.api.DeleteFile(context.Background(), fs.driveID, f.DocumentID); err != nil {
				_ = fs.Refresh(context.Background())
				return err
			}
		}
		fs.mu.Lock()
		delete(fs.files, cleanRelPath(f.Path))
		fs.mu.Unlock()
	}

	fs.mu.Lock()
	if fs.remoteDirs {
		fs.mu.Unlock()
		return fs.removeFolder(rel, true)
	}
	delete(fs.dirs, rel)
	for d := range fs.dirs {
		if strings.HasPrefix(d, prefix) {
			delete(fs.dirs, d)
		}
	}
	for p := range fs.localMeta {
		if strings.HasPrefix(p, prefix) {
			delete(fs.localMeta, p)
			delete(fs.localMetaTime, p)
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

	if isLocalOnlyMeta(rel) {
		if _, ok := fs.localMetaDirs[rel]; !ok {
			return nil, os.ErrNotExist
		}
		var out []os.FileInfo
		for p, data := range fs.localMeta {
			parent := path.Dir(p)
			if parent == "." {
				parent = ""
			}
			if parent == rel {
				ts := fs.localMetaTime[p]
				if ts.IsZero() {
					ts = time.Now()
				}
				out = append(out, &odFileInfo{
					name:    path.Base(p),
					size:    int64(len(data)),
					mode:    0o644,
					modTime: ts,
					isDir:   false,
				})
			}
		}
		for d, ts := range fs.localMetaDirs {
			if d == rel {
				continue
			}
			parent := path.Dir(d)
			if parent == "." {
				parent = ""
			}
			if parent == rel {
				out = append(out, &odFileInfo{
					name:    path.Base(d),
					size:    0,
					mode:    os.ModeDir | 0o755,
					modTime: ts,
					isDir:   true,
				})
			}
		}
		sort.Slice(out, func(i, j int) bool { return out[i].Name() < out[j].Name() })
		return out, nil
	}

	if _, ok := fs.dirs[rel]; !ok {
		return nil, os.ErrNotExist
	}

	seenDirs := make(map[string]os.FileInfo)
	var out []os.FileInfo

	for fPath, entry := range fs.files {
		if isLocalOnlyMeta(fPath) {
			continue
		}
		parent := path.Dir(fPath)
		if parent == "." {
			parent = ""
		}
		if parent == rel {
			if de, ok := fs.dirtyFiles[fPath]; ok {
				de.mu.Lock()
				if !de.deleted {
					out = append(out, &odFileInfo{
						name:    path.Base(fPath),
						size:    int64(len(de.data)),
						mode:    0o644,
						modTime: de.modTime,
						isDir:   false,
					})
					de.mu.Unlock()
					continue
				}
				de.mu.Unlock()
			}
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
		if dPath == "" || dPath == rel || isLocalOnlyMeta(dPath) {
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

func folderError(err error) error {
	var apiErr *client.APIError
	if errors.As(err, &apiErr) {
		switch apiErr.Status {
		case 401, 403:
			return os.ErrPermission
		case 404:
			return os.ErrNotExist
		case 409:
			return os.ErrExist
		case 400:
			return os.ErrInvalid
		}
	}
	return err
}

func (fs *OpenDriveFS) MkdirAll(filename string, perm os.FileMode) error {
	if fs.readOnly {
		return os.ErrPermission
	}
	rel := cleanRelPath(filename)
	if rel == "" {
		return nil
	}
	fs.treeMu.Lock()
	defer fs.treeMu.Unlock()
	fs.mu.Lock()
	defer fs.mu.Unlock()
	if isLocalOnlyMeta(rel) {
		fs.localMetaDirs[rel] = time.Now()
		fs.ensureLocalMetaParentDirsLocked(rel)
		return nil
	}
	if _, exists := fs.files[rel]; exists {
		return os.ErrExist
	}
	if _, exists := fs.dirs[rel]; exists {
		return nil
	}
	// Never acknowledge a new directory that exists only in this process.
	if !fs.remoteDirs {
		return errors.New("update your OpenDrive server to create folders")
	}
	if err := fs.api.CreateFolder(context.Background(), fs.driveID, rel); err != nil {
		return folderError(err)
	}
	fs.dirs[rel] = time.Now()
	fs.ensureParentDirsLocked(rel)
	return nil
}

func (fs *OpenDriveFS) moveFolder(from, to string) error {
	if err := fs.FlushAll(context.Background()); err != nil {
		return err
	}
	fs.treeMu.Lock()
	defer fs.treeMu.Unlock()
	fs.mu.Lock()
	defer fs.mu.Unlock()
	if fs.existsLocked(to) {
		return os.ErrExist
	}
	prefix := from + "/"
	for p := range fs.dirtyFiles {
		if strings.HasPrefix(p, prefix) {
			return errors.New("close open files before moving this folder")
		}
	}
	if err := fs.api.MoveFolder(context.Background(), fs.driveID, from, to); err != nil {
		return folderError(err)
	}
	for p, f := range fs.files {
		if strings.HasPrefix(p, prefix) {
			delete(fs.files, p)
			f.Path = to + p[len(from):]
			f.FolderID = path.Dir(f.Path)
			fs.files[f.Path] = f
		}
	}
	for p, ts := range fs.dirs {
		if p == from || strings.HasPrefix(p, prefix) {
			delete(fs.dirs, p)
			fs.dirs[to+p[len(from):]] = ts
		}
	}
	for p, data := range fs.localMeta {
		if strings.HasPrefix(p, prefix) {
			dst := to + p[len(from):]
			fs.localMeta[dst], fs.localMetaTime[dst] = data, fs.localMetaTime[p]
			delete(fs.localMeta, p)
			delete(fs.localMetaTime, p)
		}
	}
	fs.ensureParentDirsLocked(to)
	return nil
}

func (fs *OpenDriveFS) removeFolder(rel string, recursive bool) error {
	fs.treeMu.Lock()
	defer fs.treeMu.Unlock()
	fs.mu.Lock()
	defer fs.mu.Unlock()
	err := fs.api.DeleteFolder(context.Background(), fs.driveID, rel, recursive)
	// Parents inferred from old files can disappear when their last child goes.
	if err != nil && !errors.Is(folderError(err), os.ErrNotExist) {
		return folderError(err)
	}
	for d := range fs.dirs {
		if d == rel || strings.HasPrefix(d, rel+"/") {
			delete(fs.dirs, d)
		}
	}
	for p := range fs.localMeta {
		if strings.HasPrefix(p, rel+"/") {
			delete(fs.localMeta, p)
			delete(fs.localMetaTime, p)
		}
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
// billy.Change (required by go-nfs CREATE / SETATTR for macOS Finder copies)
// ---------------------------------------------------------------------------

func (fs *OpenDriveFS) existsLocked(rel string) bool {
	if isLocalOnlyMeta(rel) {
		if _, ok := fs.localMeta[rel]; ok {
			return true
		}
		if _, ok := fs.localMetaDirs[rel]; ok {
			return true
		}
		return false
	}
	if _, ok := fs.dirtyFiles[rel]; ok {
		return true
	}
	if _, ok := fs.files[rel]; ok {
		return true
	}
	if _, ok := fs.dirs[rel]; ok {
		return true
	}
	return false
}

func (fs *OpenDriveFS) Chmod(name string, mode os.FileMode) error {
	if fs.readOnly {
		return os.ErrPermission
	}
	rel := cleanRelPath(name)
	fs.mu.RLock()
	exists := fs.existsLocked(rel)
	fs.mu.RUnlock()
	if !exists {
		return os.ErrNotExist
	}
	return nil
}

func (fs *OpenDriveFS) Lchown(name string, uid, gid int) error {
	return fs.Chown(name, uid, gid)
}

func (fs *OpenDriveFS) Chown(name string, uid, gid int) error {
	if fs.readOnly {
		return os.ErrPermission
	}
	rel := cleanRelPath(name)
	fs.mu.RLock()
	exists := fs.existsLocked(rel)
	fs.mu.RUnlock()
	if !exists {
		return os.ErrNotExist
	}
	return nil
}

func (fs *OpenDriveFS) Chtimes(name string, atime, mtime time.Time) error {
	if fs.readOnly {
		return os.ErrPermission
	}
	rel := cleanRelPath(name)
	fs.mu.Lock()
	defer fs.mu.Unlock()

	if isLocalOnlyMeta(rel) {
		if _, ok := fs.localMeta[rel]; ok {
			fs.localMetaTime[rel] = mtime
			return nil
		}
		if _, ok := fs.localMetaDirs[rel]; ok {
			fs.localMetaDirs[rel] = mtime
			return nil
		}
		return os.ErrNotExist
	}

	found := false
	if de, ok := fs.dirtyFiles[rel]; ok {
		de.mu.Lock()
		if !de.deleted {
			de.modTime = mtime
			found = true
		}
		de.mu.Unlock()
	}
	if f, ok := fs.files[rel]; ok {
		f.UpdatedAt = mtime.UTC().Format(time.RFC3339)
		fs.files[rel] = f
		found = true
	}
	if _, ok := fs.dirs[rel]; ok {
		fs.dirs[rel] = mtime
		found = true
	}
	if !found {
		return os.ErrNotExist
	}
	return nil
}

// ---------------------------------------------------------------------------
// Cloud File Handle (lazy chunked reads + shared coalesced dirty write buffer)
// ---------------------------------------------------------------------------

type odFileHandle struct {
	fs         *OpenDriveFS
	relPath    string
	flag       int
	exists     bool
	entry      client.FileEntry
	offset     int64
	writeMode  bool
	dirtyEntry *dirtyEntry
	mutated    bool
	closed     bool
	mu         sync.Mutex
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
	de := h.dirtyEntry
	if de == nil {
		de = h.fs.getDirtyEntry(h.relPath)
	}
	if de != nil {
		de.mu.Lock()
		if !de.deleted {
			if off >= int64(len(de.data)) {
				de.mu.Unlock()
				return 0, io.EOF
			}
			n := copy(p, de.data[off:])
			de.mu.Unlock()
			return n, nil
		}
		de.mu.Unlock()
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
	if !h.writeMode || h.dirtyEntry == nil {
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

	h.fs.mu.Lock()
	de := h.dirtyEntry
	de.mu.Lock()
	if end > len(de.data) {
		grown := make([]byte, end)
		copy(grown, de.data)
		de.data = grown
	}
	copy(de.data[h.offset:], p)
	now := time.Now()
	de.modTime = now
	de.version++
	de.dirty = true
	newSize := int64(len(de.data))
	de.mu.Unlock()

	if f, ok := h.fs.files[h.relPath]; ok {
		f.SizeBytes = newSize
		f.UpdatedAt = now.UTC().Format(time.RFC3339)
		h.fs.files[h.relPath] = f
	}
	h.fs.mu.Unlock()

	h.offset = end64
	h.mutated = true
	return len(p), nil
}

func (h *odFileHandle) Seek(offset int64, whence int) (int64, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	var size int64
	de := h.dirtyEntry
	if de == nil {
		de = h.fs.getDirtyEntry(h.relPath)
	}
	if de != nil {
		de.mu.Lock()
		size = int64(len(de.data))
		de.mu.Unlock()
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
	if !h.writeMode || h.dirtyEntry == nil {
		return os.ErrPermission
	}
	if size < 0 || size > maxMountWriteBytes {
		return os.ErrInvalid
	}

	h.fs.mu.Lock()
	de := h.dirtyEntry
	de.mu.Lock()
	if size < int64(len(de.data)) {
		de.data = de.data[:size]
	} else if size > int64(len(de.data)) {
		grown := make([]byte, size)
		copy(grown, de.data)
		de.data = grown
	}
	now := time.Now()
	de.modTime = now
	de.version++
	de.dirty = true
	de.mu.Unlock()

	if f, ok := h.fs.files[h.relPath]; ok {
		f.SizeBytes = size
		f.UpdatedAt = now.UTC().Format(time.RFC3339)
		h.fs.files[h.relPath] = f
	}
	h.fs.mu.Unlock()

	h.mutated = true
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

	de := h.dirtyEntry
	if de == nil {
		return nil
	}

	h.fs.mu.Lock()
	de.mu.Lock()
	if de.activeHandles > 0 {
		de.activeHandles--
	}
	if h.mutated && de.dirty && !de.deleted {
		h.fs.scheduleFlushLocked(h.relPath, de)
	} else if !de.dirty && de.activeHandles == 0 && h.fs.dirtyFiles[h.relPath] == de {
		if de.timer != nil {
			de.timer.Stop()
			de.timer = nil
		}
		delete(h.fs.dirtyFiles, h.relPath)
	}
	de.mu.Unlock()
	h.fs.mu.Unlock()
	return nil
}

// ---------------------------------------------------------------------------
// RAM-Only Handle for OS Metadata Junk Files (._*, .DS_Store, .Trashes, etc.)
// ---------------------------------------------------------------------------

type localMetaFileHandle struct {
	fs        *OpenDriveFS
	relPath   string
	offset    int64
	writeMode bool
	closed    bool
	mu        sync.Mutex
}

func (h *localMetaFileHandle) Name() string { return h.relPath }

func (h *localMetaFileHandle) Read(p []byte) (int, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	n, err := h.readAtLocked(p, h.offset)
	h.offset += int64(n)
	return n, err
}

func (h *localMetaFileHandle) ReadAt(p []byte, off int64) (int, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.readAtLocked(p, off)
}

func (h *localMetaFileHandle) readAtLocked(p []byte, off int64) (int, error) {
	h.fs.mu.RLock()
	data, ok := h.fs.localMeta[h.relPath]
	if !ok || off >= int64(len(data)) {
		h.fs.mu.RUnlock()
		return 0, io.EOF
	}
	n := copy(p, data[off:])
	h.fs.mu.RUnlock()
	return n, nil
}

func (h *localMetaFileHandle) Write(p []byte) (int, error) {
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

	h.fs.mu.Lock()
	data := h.fs.localMeta[h.relPath]
	if end > len(data) {
		grown := make([]byte, end)
		copy(grown, data)
		data = grown
	}
	copy(data[h.offset:], p)
	h.fs.localMeta[h.relPath] = data
	h.fs.localMetaTime[h.relPath] = time.Now()
	h.fs.mu.Unlock()

	h.offset = end64
	return len(p), nil
}

func (h *localMetaFileHandle) Seek(offset int64, whence int) (int64, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.fs.mu.RLock()
	size := int64(len(h.fs.localMeta[h.relPath]))
	h.fs.mu.RUnlock()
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

func (h *localMetaFileHandle) Truncate(size int64) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.writeMode {
		return os.ErrPermission
	}
	if size < 0 || size > maxMountWriteBytes {
		return os.ErrInvalid
	}
	h.fs.mu.Lock()
	data := h.fs.localMeta[h.relPath]
	if size < int64(len(data)) {
		data = data[:size]
	} else if size > int64(len(data)) {
		grown := make([]byte, size)
		copy(grown, data)
		data = grown
	}
	h.fs.localMeta[h.relPath] = data
	h.fs.localMetaTime[h.relPath] = time.Now()
	h.fs.mu.Unlock()
	return nil
}

func (h *localMetaFileHandle) Lock() error   { return nil }
func (h *localMetaFileHandle) Unlock() error { return nil }

func (h *localMetaFileHandle) Close() error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.closed = true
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
