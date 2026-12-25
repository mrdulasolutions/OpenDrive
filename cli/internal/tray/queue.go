package tray

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
	"github.com/mrdulasolutions/OpenDrive/cli/internal/config"
)

var queueIDCounter uint64

// QueuedWrite represents a single file write buffered locally while offline.
type QueuedWrite struct {
	ID               string    `json:"id"`
	DriveID          string    `json:"drive_id"`
	Path             string    `json:"path"`
	ContentBase64    string    `json:"content_base64"`
	ExpectedRevision int       `json:"expected_revision,omitempty"`
	QueuedAt         time.Time `json:"queued_at"`
	LastError        string    `json:"last_error,omitempty"`
}

// FlushResult summarizes the outcome of replaying queued offline writes.
type FlushResult struct {
	Succeeded int      `json:"succeeded"`
	Failed    int      `json:"failed"`
	Remaining int      `json:"remaining"`
	Errors    []string `json:"errors,omitempty"`
}

// OfflineQueue persists pending writes to JSON so offline edits survive restarts
// and automatically replay with optimistic concurrency (3-way merge) on reconnect.
type OfflineQueue struct {
	mu    sync.Mutex
	path  string
	items []QueuedWrite
}

// DefaultQueuePath returns ~/.config/opendrive/offline-queue.json.
func DefaultQueuePath() (string, error) {
	dir, err := config.ConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "offline-queue.json"), nil
}

// NewOfflineQueue opens (or creates) a JSON-backed offline write queue at path.
// If path is empty, it defaults to ~/.config/opendrive/offline-queue.json.
func NewOfflineQueue(filePath string) (*OfflineQueue, error) {
	if filePath == "" {
		var err error
		filePath, err = DefaultQueuePath()
		if err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(filepath.Dir(filePath), 0o700); err != nil {
		return nil, err
	}
	q := &OfflineQueue{
		path:  filePath,
		items: []QueuedWrite{},
	}
	if err := q.loadLocked(); err != nil {
		return nil, err
	}
	return q, nil
}

// Path returns the JSON file path backing this queue.
func (q *OfflineQueue) Path() string {
	return q.path
}

func (q *OfflineQueue) loadLocked() error {
	data, err := os.ReadFile(q.path)
	if os.IsNotExist(err) {
		q.items = []QueuedWrite{}
		return nil
	}
	if err != nil {
		return err
	}
	if len(data) == 0 {
		q.items = []QueuedWrite{}
		return nil
	}
	var items []QueuedWrite
	if err := json.Unmarshal(data, &items); err != nil {
		return fmt.Errorf("parse offline queue %s: %w", q.path, err)
	}
	if items == nil {
		items = []QueuedWrite{}
	}
	q.items = items
	return nil
}

func (q *OfflineQueue) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(q.path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(q.items, "", "  ")
	if err != nil {
		return err
	}
	tmpPath := fmt.Sprintf("%s.tmp.%d", q.path, time.Now().UnixNano())
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, q.path); err != nil {
		_ = os.Remove(tmpPath)
		return os.WriteFile(q.path, data, 0o600)
	}
	return nil
}

// Enqueue records a write in the persistent offline queue.
func (q *OfflineQueue) Enqueue(driveID, filePath string, rawBytes []byte, expectedRevision int, lastErr string) (QueuedWrite, error) {
	if driveID == "" {
		driveID = "default"
	}
	seq := atomic.AddUint64(&queueIDCounter, 1)
	item := QueuedWrite{
		ID:               fmt.Sprintf("qw_%d_%d", time.Now().UnixNano(), seq),
		DriveID:          driveID,
		Path:             filePath,
		ContentBase64:    base64.StdEncoding.EncodeToString(rawBytes),
		ExpectedRevision: expectedRevision,
		QueuedAt:         time.Now().UTC(),
		LastError:        lastErr,
	}

	q.mu.Lock()
	defer q.mu.Unlock()
	q.items = append(q.items, item)
	if err := q.saveLocked(); err != nil {
		return QueuedWrite{}, err
	}
	return item, nil
}

// List returns a snapshot of all currently queued writes.
func (q *OfflineQueue) List() []QueuedWrite {
	q.mu.Lock()
	defer q.mu.Unlock()
	out := make([]QueuedWrite, len(q.items))
	copy(out, q.items)
	return out
}

// Count returns the number of pending writes in the queue.
func (q *OfflineQueue) Count() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.items)
}

func isPermanentAPIError(err error) bool {
	var apiErr *client.APIError
	if !errors.As(err, &apiErr) {
		return false
	}
	// Keep transient server / rate-limit / auth errors in the queue; only treat
	// malformed client errors (other than 401/403/408/409/429) as non-retryable.
	if apiErr.Status >= 500 || apiErr.Status == 408 || apiErr.Status == 429 || apiErr.Status == 401 || apiErr.Status == 403 || apiErr.Status == 409 {
		return false
	}
	return apiErr.Status >= 400 && apiErr.Status < 500
}

// Flush replays queued writes in FIFO order via api.WriteBytes so the server
// automatically performs 3-way merges or preserves conflict copies on reconnect.
// Succeeded items are removed; items that fail due to network/transient errors
// remain persisted with LastError updated.
func (q *OfflineQueue) Flush(ctx context.Context, api *client.Client) (FlushResult, error) {
	if api == nil {
		return FlushResult{Remaining: q.Count()}, fmt.Errorf("nil api client")
	}

	snapshot := q.List()
	if len(snapshot) == 0 {
		return FlushResult{}, nil
	}

	succeededIDs := make(map[string]struct{})
	failedErrors := make(map[string]string)
	var res FlushResult

	for _, item := range snapshot {
		if ctx.Err() != nil {
			res.Errors = append(res.Errors, ctx.Err().Error())
			break
		}
		rawBytes, decErr := base64.StdEncoding.DecodeString(item.ContentBase64)
		if decErr != nil {
			// Corrupt entry cannot be replayed; drop it and report.
			succeededIDs[item.ID] = struct{}{}
			res.Failed++
			res.Errors = append(res.Errors, fmt.Sprintf("%s: invalid base64 payload: %v", item.Path, decErr))
			continue
		}

		_, err := api.WriteBytes(ctx, item.DriveID, item.Path, rawBytes, item.ExpectedRevision)
		if err == nil {
			succeededIDs[item.ID] = struct{}{}
			res.Succeeded++
			continue
		}

		if isPermanentAPIError(err) {
			// Keep record of error; still keep in queue only if network/transient.
			// For unexpected 4xx (e.g. 400 invalid path), drop to avoid infinite stuck queue.
			succeededIDs[item.ID] = struct{}{}
			res.Failed++
			res.Errors = append(res.Errors, fmt.Sprintf("%s: %v", item.Path, err))
			continue
		}

		// Network error or transient server error: keep in queue for retry on reconnect.
		failedErrors[item.ID] = err.Error()
		res.Failed++
		res.Errors = append(res.Errors, fmt.Sprintf("%s: %v", item.Path, err))
	}

	q.mu.Lock()
	remaining := make([]QueuedWrite, 0, len(q.items))
	for _, item := range q.items {
		if _, done := succeededIDs[item.ID]; done {
			continue
		}
		if errMsg, hasErr := failedErrors[item.ID]; hasErr {
			item.LastError = errMsg
		}
		remaining = append(remaining, item)
	}
	q.items = remaining
	res.Remaining = len(q.items)
	saveErr := q.saveLocked()
	q.mu.Unlock()

	return res, saveErr
}
