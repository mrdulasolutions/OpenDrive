package client

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

type APIError struct {
	Status  int
	Code    string
	Message string
	Raw     map[string]any
}

func (e *APIError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("opendrive api error (%d %s): %s", e.Status, e.Code, e.Message)
	}
	return fmt.Sprintf("opendrive api error (%d)", e.Status)
}

type Client struct {
	BaseURL              string
	APIKey               string
	DefaultDrive         string
	CFAccessClientID     string
	CFAccessClientSecret string
	HTTP                 *http.Client
}

func New(baseURL, apiKey, defaultDrive string) *Client {
	if defaultDrive == "" {
		defaultDrive = "default"
	}
	return &Client{
		BaseURL:              strings.TrimRight(baseURL, "/"),
		APIKey:               apiKey,
		DefaultDrive:         defaultDrive,
		CFAccessClientID:     os.Getenv("CF_ACCESS_CLIENT_ID"),
		CFAccessClientSecret: os.Getenv("CF_ACCESS_CLIENT_SECRET"),
		HTTP: &http.Client{
			Timeout: 60 * time.Second,
		},
	}
}

func (c *Client) applyAuthHeaders(req *http.Request) {
	if c.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}
	if c.CFAccessClientID != "" && c.CFAccessClientSecret != "" {
		req.Header.Set("CF-Access-Client-Id", c.CFAccessClientID)
		req.Header.Set("CF-Access-Client-Secret", c.CFAccessClientSecret)
	}
}

type Drive struct {
	ID          string `json:"id"`
	WorkspaceID string `json:"workspace_id"`
	Name        string `json:"name"`
	Slug        string `json:"slug"`
	Description string `json:"description"`
	IsDefault   bool   `json:"is_default"`
	CreatedAt   string `json:"created_at"`
}

type FileEntry struct {
	DocumentID string  `json:"document_id"`
	DriveID    string  `json:"drive_id"`
	Path       string  `json:"path"`
	Filename   string  `json:"filename"`
	FolderID   string  `json:"folder_id"`
	Format     string  `json:"format"`
	IsBinary   bool    `json:"is_binary"`
	SizeBytes  int64   `json:"size_bytes"`
	Revision   int     `json:"revision"`
	SHA256     string  `json:"sha256"`
	ExternalID *string `json:"external_id"`
	CreatedAt  string  `json:"created_at"`
	UpdatedAt  string  `json:"updated_at"`
	DeletedAt  *string `json:"deleted_at"`
}

type FolderEntry struct {
	Path      string `json:"path"`
	CreatedAt string `json:"created_at"`
}

type FilePage struct {
	Folders    []FolderEntry `json:"folders,omitempty"`
	DriveID    string        `json:"drive_id"`
	Files      []FileEntry   `json:"files"`
	NextCursor *string       `json:"next_cursor"`
	Complete   bool          `json:"complete"`
}

type ReadResult struct {
	DocumentID string `json:"document_id"`
	Path       string `json:"path"`
	Revision   int    `json:"revision"`
	Format     string `json:"format"`
	IsBinary   bool   `json:"is_binary"`
	SizeBytes  int64  `json:"size_bytes"`
	Text       string `json:"text"`
	StartLine  int    `json:"start_line"`
	EndLine    int    `json:"end_line"`
	TotalLines int    `json:"total_lines"`
	Truncated  bool   `json:"truncated"`
}

type WriteResult struct {
	File               FileEntry `json:"file"`
	Merged             bool      `json:"merged"`
	MergedFromRevision *int      `json:"merged_from_revision"`
}

type GrepMatch struct {
	DocumentID string `json:"document_id"`
	Path       string `json:"path"`
	LineNumber int    `json:"line_number"`
	Line       string `json:"line"`
	MatchStart int    `json:"match_start"`
	MatchEnd   int    `json:"match_end"`
}

type GrepResult struct {
	DriveID      string      `json:"drive_id"`
	Pattern      string      `json:"pattern"`
	FilesScanned int         `json:"files_scanned"`
	Matches      []GrepMatch `json:"matches"`
	Truncated    bool        `json:"truncated"`
}

type RevisionEntry struct {
	ID                 string `json:"id"`
	DocumentID         string `json:"document_id"`
	Revision           int    `json:"revision"`
	SizeBytes          int64  `json:"size_bytes"`
	SHA256             string `json:"sha256"`
	Actor              string `json:"actor"`
	Summary            string `json:"summary"`
	MergedFromRevision *int   `json:"merged_from_revision"`
	CreatedAt          string `json:"created_at"`
}

type DriveEvent struct {
	Seq        int64          `json:"seq"`
	Type       string         `json:"type"`
	DriveID    string         `json:"drive_id"`
	DocumentID string         `json:"document_id"`
	Path       string         `json:"path"`
	Revision   int            `json:"revision"`
	Actor      string         `json:"actor"`
	Timestamp  string         `json:"timestamp"`
	Meta       map[string]any `json:"meta,omitempty"`
}

func (c *Client) drive(driveID string) string {
	if driveID == "" {
		return url.PathEscape(c.DefaultDrive)
	}
	return url.PathEscape(driveID)
}

func (c *Client) doJSON(ctx context.Context, method, path string, body any, out any) error {
	var bodyReader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, bodyReader)
	if err != nil {
		return err
	}
	c.applyAuthHeaders(req)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}

	if resp.StatusCode >= 400 {
		apiErr := &APIError{Status: resp.StatusCode}
		var payload map[string]any
		if json.Unmarshal(respBytes, &payload) == nil {
			apiErr.Raw = payload
			if v, ok := payload["error"].(string); ok {
				apiErr.Code = v
			}
			if v, ok := payload["message"].(string); ok {
				apiErr.Message = v
			}
		} else {
			apiErr.Message = string(respBytes)
		}
		return apiErr
	}

	if out != nil && len(respBytes) > 0 {
		return json.Unmarshal(respBytes, out)
	}
	return nil
}

func (c *Client) RawRequest(ctx context.Context, method, path string, body any) (int, []byte, error) {
	var bodyReader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, bodyReader)
	if err != nil {
		return 0, nil, err
	}
	c.applyAuthHeaders(req)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return resp.StatusCode, b, err
}

func (c *Client) Bootstrap(ctx context.Context, orgName, workspaceName, driveName string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "POST", "/v1/bootstrap", map[string]string{
		"org_name":       orgName,
		"workspace_name": workspaceName,
		"drive_name":     driveName,
	}, &out)
	return out, err
}

func (c *Client) Workspace(ctx context.Context) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "GET", "/v1/workspace", nil, &out)
	return out, err
}

func (c *Client) ListDrives(ctx context.Context) ([]Drive, error) {
	var out struct {
		Drives []Drive `json:"drives"`
	}
	if err := c.doJSON(ctx, "GET", "/v1/drives", nil, &out); err != nil {
		return nil, err
	}
	return out.Drives, nil
}

func (c *Client) CreateDrive(ctx context.Context, name, description string) (*Drive, error) {
	var out struct {
		Drive Drive `json:"drive"`
	}
	if err := c.doJSON(ctx, "POST", "/v1/drives", map[string]string{
		"name":        name,
		"description": description,
	}, &out); err != nil {
		return nil, err
	}
	return &out.Drive, nil
}

func (c *Client) ListFiles(ctx context.Context, driveID, folderID, prefix string, includeDeleted bool, limit int) (*FilePage, error) {
	return c.ListFilesCursor(ctx, driveID, folderID, prefix, "", includeDeleted, limit)
}

func (c *Client) ListFilesCursor(ctx context.Context, driveID, folderID, prefix, cursor string, includeDeleted bool, limit int) (*FilePage, error) {
	q := url.Values{"include_folders": {"true"}}
	if folderID != "" {
		q.Set("folder_id", folderID)
	}
	if prefix != "" {
		q.Set("prefix", prefix)
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	if includeDeleted {
		q.Set("include_deleted", "true")
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	var out FilePage
	err := c.doJSON(ctx, "GET", fmt.Sprintf("/v1/drives/%s/files?%s", c.drive(driveID), q.Encode()), nil, &out)
	return &out, err
}

// ListAllFiles follows next_cursor pagination until every file in the drive is returned.
func (c *Client) ListAllFiles(ctx context.Context, driveID string, includeDeleted bool) ([]FileEntry, error) {
	files, _, err := c.ListTree(ctx, driveID, includeDeleted)
	return files, err
}

// A nil folder list means that the server predates persistent folders.
func (c *Client) ListTree(ctx context.Context, driveID string, includeDeleted bool) ([]FileEntry, []FolderEntry, error) {
	var all []FileEntry
	var folders []FolderEntry
	cursor := ""
	for pageNum := 0; pageNum < 1000; pageNum++ {
		page, err := c.ListFilesCursor(ctx, driveID, "", "", cursor, includeDeleted, 500)
		if err != nil {
			return nil, nil, err
		}
		if page.Folders != nil {
			if folders == nil {
				folders = []FolderEntry{}
			}
			folders = append(folders, page.Folders...)
		}
		all = append(all, page.Files...)
		if page.Complete || page.NextCursor == nil || *page.NextCursor == "" || *page.NextCursor == cursor {
			break
		}
		cursor = *page.NextCursor
	}
	return all, folders, nil
}

func (c *Client) CreateFolder(ctx context.Context, driveID, name string) error {
	return c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/folders", c.drive(driveID)), map[string]any{"path": name, "exist_ok": true}, nil)
}

func (c *Client) MoveFolder(ctx context.Context, driveID, from, to string) error {
	return c.doJSON(ctx, "PATCH", fmt.Sprintf("/v1/drives/%s/folders", c.drive(driveID)), map[string]any{"path": from, "to": to}, nil)
}

func (c *Client) DeleteFolder(ctx context.Context, driveID, name string, recursive bool) error {
	return c.doJSON(ctx, "DELETE", fmt.Sprintf("/v1/drives/%s/folders", c.drive(driveID)), map[string]any{"path": name, "recursive": recursive}, nil)
}

func (c *Client) Glob(ctx context.Context, driveID, pattern, folderID string, limit int) (*FilePage, error) {
	q := url.Values{"pattern": {pattern}}
	if folderID != "" {
		q.Set("folder_id", folderID)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	var out FilePage
	err := c.doJSON(ctx, "GET", fmt.Sprintf("/v1/drives/%s/files/glob?%s", c.drive(driveID), q.Encode()), nil, &out)
	return &out, err
}

func (c *Client) Grep(ctx context.Context, driveID, pattern, glob string, regex, caseSensitive bool, limit int) (*GrepResult, error) {
	payload := map[string]any{
		"pattern":        pattern,
		"regex":          regex,
		"case_sensitive": caseSensitive,
	}
	if glob != "" {
		payload["glob"] = glob
	}
	if limit > 0 {
		payload["limit"] = limit
	}
	var out GrepResult
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files/grep", c.drive(driveID)), payload, &out)
	return &out, err
}

func (c *Client) ReadLines(ctx context.Context, driveID, docID string, startLine, lineCount, revision int) (*ReadResult, error) {
	q := url.Values{}
	if startLine > 0 {
		q.Set("start_line", strconv.Itoa(startLine))
	}
	if lineCount > 0 {
		q.Set("line_count", strconv.Itoa(lineCount))
	}
	if revision > 0 {
		q.Set("revision", strconv.Itoa(revision))
	}
	var out ReadResult
	err := c.doJSON(ctx, "GET", fmt.Sprintf("/v1/drives/%s/files/%s/content?%s", c.drive(driveID), url.PathEscape(docID), q.Encode()), nil, &out)
	return &out, err
}

// ReadBytesRange streams an exact byte range from R2 via HTTP Range header.
func (c *Client) ReadBytesRange(ctx context.Context, driveID, docID string, offset, length int64) ([]byte, error) {
	endpoint := fmt.Sprintf("%s/v1/drives/%s/files/%s/content?raw=1", c.BaseURL, c.drive(driveID), url.PathEscape(docID))
	req, err := http.NewRequestWithContext(ctx, "GET", endpoint, nil)
	if err != nil {
		return nil, err
	}
	c.applyAuthHeaders(req)
	if length > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", offset, offset+length-1))
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		return []byte{}, nil
	}
	if resp.StatusCode >= 400 {
		b, _ := io.ReadAll(resp.Body)
		return nil, fmt.Errorf("range read failed (%d): %s", resp.StatusCode, string(b))
	}
	return io.ReadAll(resp.Body)
}

const multipartThresholdBytes int64 = 12 * 1024 * 1024 // 12 MiB

// UploadReaderMultipart streams a large file of any size (up to R2's 5 TiB max)
// in 16 MiB chunks via /v1/drives/:driveId/uploads/* without buffering the whole file in RAM.
func (c *Client) UploadReaderMultipart(ctx context.Context, driveID, filePath string, r io.Reader, expectedRevision int) (*WriteResult, error) {
	initBody := map[string]any{
		"path":         filePath,
		"content_type": "application/octet-stream",
	}
	if expectedRevision > 0 {
		initBody["expected_revision"] = expectedRevision
	}
	var initResp struct {
		UploadID       string `json:"upload_id"`
		R2Key          string `json:"r2_key"`
		DocumentID     string `json:"document_id"`
		Path           string `json:"path"`
		Format         string `json:"format"`
		ChunkSizeBytes int64  `json:"chunk_size_bytes"`
	}
	if err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/uploads/init", c.drive(driveID)), initBody, &initResp); err != nil {
		return nil, err
	}

	chunkSize := initResp.ChunkSizeBytes
	if chunkSize <= 0 {
		chunkSize = 16 * 1024 * 1024
	}
	buf := make([]byte, chunkSize)
	type uploadedPart struct {
		PartNumber int    `json:"partNumber"`
		ETag       string `json:"etag"`
	}
	var parts []uploadedPart
	partNum := 0

	abortUpload := func() {
		_ = c.doJSON(ctx, "DELETE", fmt.Sprintf("/v1/drives/%s/uploads/%s?key=%s", c.drive(driveID), url.PathEscape(initResp.UploadID), url.QueryEscape(initResp.R2Key)), nil, nil)
	}

	for {
		n, readErr := io.ReadFull(r, buf)
		if n > 0 {
			partNum++
			endpoint := fmt.Sprintf("%s/v1/drives/%s/uploads/%s/parts/%d?key=%s",
				c.BaseURL, c.drive(driveID), url.PathEscape(initResp.UploadID), partNum, url.QueryEscape(initResp.R2Key))
			req, err := http.NewRequestWithContext(ctx, "PUT", endpoint, bytes.NewReader(buf[:n]))
			if err != nil {
				abortUpload()
				return nil, err
			}
			c.applyAuthHeaders(req)
			req.Header.Set("Content-Type", "application/octet-stream")
			resp, err := c.HTTP.Do(req)
			if err != nil {
				abortUpload()
				return nil, err
			}
			bodyBytes, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if resp.StatusCode >= 400 {
				abortUpload()
				return nil, fmt.Errorf("multipart part %d failed (%d): %s", partNum, resp.StatusCode, string(bodyBytes))
			}
			var partResp struct {
				PartNumber int    `json:"part_number"`
				ETag       string `json:"etag"`
			}
			if err := json.Unmarshal(bodyBytes, &partResp); err != nil {
				abortUpload()
				return nil, err
			}
			parts = append(parts, uploadedPart{PartNumber: partResp.PartNumber, ETag: partResp.ETag})
		}
		if readErr == io.EOF || readErr == io.ErrUnexpectedEOF {
			break
		}
		if readErr != nil {
			abortUpload()
			return nil, readErr
		}
	}

	completeBody := map[string]any{
		"r2_key":      initResp.R2Key,
		"path":        initResp.Path,
		"document_id": initResp.DocumentID,
		"format":      initResp.Format,
		"parts":       parts,
		"summary":     fmt.Sprintf("cli multipart upload (%d parts)", len(parts)),
	}
	if expectedRevision > 0 {
		completeBody["expected_revision"] = expectedRevision
	}
	var out WriteResult
	if err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/uploads/%s/complete", c.drive(driveID), url.PathEscape(initResp.UploadID)), completeBody, &out); err != nil {
		abortUpload()
		return nil, err
	}
	return &out, nil
}

func (c *Client) WriteBytes(ctx context.Context, driveID, filePath string, data []byte, expectedRevision int) (*WriteResult, error) {
	if int64(len(data)) > multipartThresholdBytes {
		return c.UploadReaderMultipart(ctx, driveID, filePath, bytes.NewReader(data), expectedRevision)
	}
	q := url.Values{"path": {filePath}}
	if expectedRevision > 0 {
		q.Set("expected_revision", strconv.Itoa(expectedRevision))
	}
	endpoint := fmt.Sprintf("%s/v1/drives/%s/files?%s", c.BaseURL, c.drive(driveID), q.Encode())
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	c.applyAuthHeaders(req)
	req.Header.Set("Content-Type", "application/octet-stream")
	if expectedRevision > 0 {
		req.Header.Set("X-Expected-Revision", strconv.Itoa(expectedRevision))
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		apiErr := &APIError{Status: resp.StatusCode}
		var payload map[string]any
		if json.Unmarshal(respBytes, &payload) == nil {
			apiErr.Raw = payload
			if v, ok := payload["error"].(string); ok {
				apiErr.Code = v
			}
			if v, ok := payload["message"].(string); ok {
				apiErr.Message = v
			}
		} else {
			apiErr.Message = string(respBytes)
		}
		return nil, apiErr
	}
	var out WriteResult
	if err := json.Unmarshal(respBytes, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) WriteText(ctx context.Context, driveID, filePath, content string, expectedRevision int, summary string) (*WriteResult, error) {
	payload := map[string]any{
		"path":    filePath,
		"content": content,
	}
	if expectedRevision > 0 {
		payload["expected_revision"] = expectedRevision
	}
	if summary != "" {
		payload["summary"] = summary
	}
	var out WriteResult
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files", c.drive(driveID)), payload, &out)
	return &out, err
}

func (c *Client) EditText(ctx context.Context, driveID, docID, oldText, newText string, replaceAll bool, expectedRevision int, summary string) (*WriteResult, error) {
	payload := map[string]any{
		"old_text":    oldText,
		"new_text":    newText,
		"replace_all": replaceAll,
	}
	if expectedRevision > 0 {
		payload["expected_revision"] = expectedRevision
	}
	if summary != "" {
		payload["summary"] = summary
	}
	var out WriteResult
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files/%s/edit", c.drive(driveID), url.PathEscape(docID)), payload, &out)
	return &out, err
}

func (c *Client) DeleteFile(ctx context.Context, driveID, docID string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "DELETE", fmt.Sprintf("/v1/drives/%s/files/%s", c.drive(driveID), url.PathEscape(docID)), nil, &out)
	return out, err
}

func (c *Client) RestoreFile(ctx context.Context, driveID, docID string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files/%s/restore", c.drive(driveID), url.PathEscape(docID)), nil, &out)
	return out, err
}

func (c *Client) ListRevisions(ctx context.Context, driveID, docID string) ([]RevisionEntry, error) {
	var out struct {
		Revisions []RevisionEntry `json:"revisions"`
	}
	if err := c.doJSON(ctx, "GET", fmt.Sprintf("/v1/drives/%s/files/%s/revisions", c.drive(driveID), url.PathEscape(docID)), nil, &out); err != nil {
		return nil, err
	}
	return out.Revisions, nil
}

func (c *Client) ListEvents(ctx context.Context, driveID string, sinceSeq int64) ([]DriveEvent, int64, error) {
	var out struct {
		Events    []DriveEvent `json:"events"`
		LatestSeq int64        `json:"latest_seq"`
	}
	err := c.doJSON(ctx, "GET", fmt.Sprintf("/v1/drives/%s/events?since_seq=%d&limit=200", c.drive(driveID), sinceSeq), nil, &out)
	return out.Events, out.LatestSeq, err
}

func (c *Client) ListKeys(ctx context.Context) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "GET", "/v1/keys", nil, &out)
	return out, err
}

func (c *Client) CreateKey(ctx context.Context, name, role string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "POST", "/v1/keys", map[string]string{"name": name, "role": role}, &out)
	return out, err
}

func (c *Client) RevokeKey(ctx context.Context, id string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "DELETE", "/v1/keys/"+url.PathEscape(id), nil, &out)
	return out, err
}

func (c *Client) RotateKey(ctx context.Context, id string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "POST", "/v1/keys/"+url.PathEscape(id)+"/rotate", nil, &out)
	return out, err
}

func (c *Client) LockdownDrive(ctx context.Context, driveID string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/lockdown", c.drive(driveID)), nil, &out)
	return out, err
}

func (c *Client) LockdownWorkspace(ctx context.Context) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "POST", "/v1/security/lockdown", nil, &out)
	return out, err
}

func (c *Client) ListSandboxTokens(ctx context.Context) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "GET", "/v1/sandbox-tokens", nil, &out)
	return out, err
}

func (c *Client) CreateSandboxToken(ctx context.Context, driveID, folderPrefix, name, access string, ttlSeconds int) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "POST", "/v1/sandbox-tokens", map[string]any{
		"drive_id":      driveID,
		"folder_prefix": folderPrefix,
		"name":          name,
		"access":        access,
		"ttl_seconds":   ttlSeconds,
	}, &out)
	return out, err
}

func (c *Client) RevokeSandboxToken(ctx context.Context, id string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "DELETE", "/v1/sandbox-tokens/"+url.PathEscape(id), nil, &out)
	return out, err
}

func (c *Client) SemanticSearch(ctx context.Context, driveID, query, folderPrefix string, limit int) (map[string]any, error) {
	payload := map[string]any{
		"query": query,
	}
	if folderPrefix != "" {
		payload["folder_prefix"] = folderPrefix
	}
	if limit > 0 {
		payload["limit"] = limit
	}
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files/semantic-search", c.drive(driveID)), payload, &out)
	return out, err
}

func (c *Client) ReadMarkdown(ctx context.Context, driveID, docID string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "GET", fmt.Sprintf("/v1/drives/%s/files/%s/content?view=markdown", c.drive(driveID), url.PathEscape(docID)), nil, &out)
	return out, err
}

func (c *Client) ListSnapshots(ctx context.Context, driveID string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "GET", fmt.Sprintf("/v1/drives/%s/snapshots", c.drive(driveID)), nil, &out)
	return out, err
}

func (c *Client) CreateSnapshot(ctx context.Context, driveID, name, description string) (map[string]any, error) {
	payload := map[string]any{
		"name": name,
	}
	if description != "" {
		payload["description"] = description
	}
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/snapshots", c.drive(driveID)), payload, &out)
	return out, err
}

func (c *Client) RestoreSnapshot(ctx context.Context, driveID, snapID string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/snapshots/%s/restore", c.drive(driveID), url.PathEscape(snapID)), nil, &out)
	return out, err
}

func (c *Client) ListLeases(ctx context.Context, driveID string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "GET", fmt.Sprintf("/v1/drives/%s/leases", c.drive(driveID)), nil, &out)
	return out, err
}

func (c *Client) AcquireLease(ctx context.Context, driveID, path, intent string, ttlSeconds int) (map[string]any, error) {
	payload := map[string]any{
		"path": path,
	}
	if intent != "" {
		payload["intent"] = intent
	}
	if ttlSeconds > 0 {
		payload["ttl_seconds"] = ttlSeconds
	}
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/leases", c.drive(driveID)), payload, &out)
	return out, err
}

func (c *Client) ReleaseLease(ctx context.Context, driveID, path string) (map[string]any, error) {
	q := url.Values{"path": {path}}
	var out map[string]any
	err := c.doJSON(ctx, "DELETE", fmt.Sprintf("/v1/drives/%s/leases?%s", c.drive(driveID), q.Encode()), nil, &out)
	return out, err
}

func (c *Client) GetFile(ctx context.Context, driveID, docID string) (*FileEntry, error) {
	var out struct {
		File FileEntry `json:"file"`
	}
	if err := c.doJSON(ctx, "GET", fmt.Sprintf("/v1/drives/%s/files/%s", c.drive(driveID), url.PathEscape(docID)), nil, &out); err != nil {
		return nil, err
	}
	return &out.File, nil
}

func (c *Client) Orient(ctx context.Context, driveID, query string, symbols []string, limit int) (map[string]any, error) {
	payload := map[string]any{}
	if query != "" {
		payload["query"] = query
	}
	if len(symbols) > 0 {
		payload["symbols"] = symbols
	}
	if limit > 0 {
		payload["limit"] = limit
	}
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/orient", c.drive(driveID)), payload, &out)
	return out, err
}

func (c *Client) FindFiles(ctx context.Context, driveID, query string, limit int) (map[string]any, error) {
	payload := map[string]any{
		"query": query,
	}
	if limit > 0 {
		payload["limit"] = limit
	}
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/find-files", c.drive(driveID)), payload, &out)
	return out, err
}

func (c *Client) MultiGrep(ctx context.Context, driveID string, queries []string, pathGlob string, limit, maxTokens int) (map[string]any, error) {
	payload := map[string]any{
		"queries": queries,
	}
	if pathGlob != "" {
		payload["path_glob"] = pathGlob
	}
	if limit > 0 {
		payload["limit"] = limit
	}
	if maxTokens > 0 {
		payload["max_tokens"] = maxTokens
	}
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/multi-grep", c.drive(driveID)), payload, &out)
	return out, err
}

func (c *Client) ReadBatch(ctx context.Context, driveID string, items []map[string]any, maxTokens int) (map[string]any, error) {
	payload := map[string]any{
		"items": items,
	}
	if maxTokens > 0 {
		payload["max_tokens"] = maxTokens
	}
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files/read-batch", c.drive(driveID)), payload, &out)
	return out, err
}

func (c *Client) ApplyChangeset(ctx context.Context, driveID, summary string, ops []map[string]any) (map[string]any, error) {
	payload := map[string]any{
		"ops": ops,
	}
	if summary != "" {
		payload["summary"] = summary
	}
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files/changeset", c.drive(driveID)), payload, &out)
	return out, err
}

func (c *Client) Outline(ctx context.Context, driveID, docID string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "GET", fmt.Sprintf("/v1/drives/%s/files/%s/outline", c.drive(driveID), url.PathEscape(docID)), nil, &out)
	return out, err
}

func (c *Client) ListArtifactRepos(ctx context.Context) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "GET", "/v1/artifacts/repos", nil, &out)
	return out, err
}

func (c *Client) CreateArtifactRepo(ctx context.Context, name, description, driveID string) (map[string]any, error) {
	payload := map[string]any{
		"name": name,
	}
	if description != "" {
		payload["description"] = description
	}
	if driveID != "" {
		payload["drive_id"] = driveID
	}
	var out map[string]any
	err := c.doJSON(ctx, "POST", "/v1/artifacts/repos", payload, &out)
	return out, err
}

func (c *Client) ForkArtifactRepo(ctx context.Context, repoName, forkName, title, driveID string) (map[string]any, error) {
	payload := map[string]any{}
	if forkName != "" {
		payload["fork_name"] = forkName
	}
	if title != "" {
		payload["title"] = title
	}
	if driveID != "" {
		payload["drive_id"] = driveID
	}
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/artifacts/repos/%s/fork", url.PathEscape(repoName)), payload, &out)
	return out, err
}

func (c *Client) ListBlackboard(ctx context.Context, driveID string) (map[string]any, error) {
	var out map[string]any
	err := c.doJSON(ctx, "GET", fmt.Sprintf("/v1/drives/%s/blackboard", c.drive(driveID)), nil, &out)
	return out, err
}

func (c *Client) SetBlackboard(ctx context.Context, driveID, key, category string, value any) (map[string]any, error) {
	payload := map[string]any{
		"value": value,
	}
	if category != "" {
		payload["category"] = category
	}
	var out map[string]any
	err := c.doJSON(ctx, "PUT", fmt.Sprintf("/v1/drives/%s/blackboard/%s", c.drive(driveID), url.PathEscape(key)), payload, &out)
	return out, err
}

func (c *Client) ListComments(ctx context.Context, driveID, path string) (map[string]any, error) {
	endpoint := fmt.Sprintf("/v1/drives/%s/comments", c.drive(driveID))
	if path != "" {
		q := url.Values{"path": {path}}
		endpoint += "?" + q.Encode()
	}
	var out map[string]any
	err := c.doJSON(ctx, "GET", endpoint, nil, &out)
	return out, err
}

func (c *Client) ReplyComment(ctx context.Context, driveID, threadID, body string) (map[string]any, error) {
	payload := map[string]any{
		"body": body,
	}
	var out map[string]any
	err := c.doJSON(ctx, "POST", fmt.Sprintf("/v1/drives/%s/comments/%s/reply", c.drive(driveID), url.PathEscape(threadID)), payload, &out)
	return out, err
}
