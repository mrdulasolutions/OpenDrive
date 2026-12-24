package mount

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const ChunkSize int64 = 256 * 1024 // 256 KiB lazy range-read chunks

// ChunkCache stores lazily fetched R2 byte chunks on local disk with LRU eviction.
type ChunkCache struct {
	dir      string
	maxBytes int64
	mu       sync.Mutex
}

func NewChunkCache(dir string, maxBytes int64) (*ChunkCache, error) {
	if maxBytes <= 0 {
		maxBytes = 10 * 1024 * 1024 * 1024 // 10 GiB default
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return &ChunkCache{dir: dir, maxBytes: maxBytes}, nil
}

func sanitizeCacheKey(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_' {
			b.WriteByte(ch)
		}
	}
	return b.String()
}

func (c *ChunkCache) chunkPath(sha256, docID string, rev int, chunkIdx int64) string {
	if hash := sanitizeCacheKey(strings.ToLower(strings.TrimSpace(sha256))); hash != "" {
		return filepath.Join(c.dir, fmt.Sprintf("sha256_%s_c%d.bin", hash, chunkIdx))
	}
	return filepath.Join(c.dir, fmt.Sprintf("%s_r%d_c%d.bin", sanitizeCacheKey(docID), rev, chunkIdx))
}

func (c *ChunkCache) Get(docID string, rev int, chunkIdx int64) ([]byte, bool) {
	return c.GetByHash("", docID, rev, chunkIdx)
}

func (c *ChunkCache) Put(docID string, rev int, chunkIdx int64, data []byte) {
	c.PutByHash("", docID, rev, chunkIdx, data)
}

// GetByHash looks up a chunk by content-addressed sha256 + chunkIdx when sha256 != "",
// falling back to docID + revision + chunkIdx when sha256 is empty.
func (c *ChunkCache) GetByHash(sha256, docID string, rev int, chunkIdx int64) ([]byte, bool) {
	p := c.chunkPath(sha256, docID, rev, chunkIdx)
	data, err := os.ReadFile(p)
	if err != nil {
		return nil, false
	}
	now := time.Now()
	_ = os.Chtimes(p, now, now)
	return data, true
}

// PutByHash stores a chunk keyed by content-addressed sha256 + chunkIdx when sha256 != "",
// falling back to docID + revision + chunkIdx when sha256 is empty.
func (c *ChunkCache) PutByHash(sha256, docID string, rev int, chunkIdx int64, data []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()

	p := c.chunkPath(sha256, docID, rev, chunkIdx)
	_ = os.WriteFile(p, data, 0o600)
	c.evictIfNeededLocked()
}

func (c *ChunkCache) evictIfNeededLocked() {
	entries, err := os.ReadDir(c.dir)
	if err != nil {
		return
	}
	type item struct {
		path  string
		size  int64
		mtime time.Time
	}
	var total int64
	items := make([]item, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		total += info.Size()
		items = append(items, item{
			path:  filepath.Join(c.dir, e.Name()),
			size:  info.Size(),
			mtime: info.ModTime(),
		})
	}
	if total <= c.maxBytes {
		return
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].mtime.Before(items[j].mtime)
	})
	for _, it := range items {
		if total <= c.maxBytes {
			break
		}
		if os.Remove(it.path) == nil {
			total -= it.size
		}
	}
}
