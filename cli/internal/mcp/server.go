package mcp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
)

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

var toolDefinitions = []map[string]any{
	{
		"name":        "list_drives",
		"description": "List shared OpenDrive drives in the current workspace.",
		"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
	},
	{
		"name":        "list_files",
		"description": "List files in an OpenDrive drive or folder.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"drive_id":  map[string]any{"type": "string"},
				"folder_id": map[string]any{"type": "string"},
				"prefix":    map[string]any{"type": "string"},
				"limit":     map[string]any{"type": "number"},
			},
		},
	},
	{
		"name":        "glob_files",
		"description": "Find files matching a ripgrep-style glob pattern (e.g. 'policies/**/*.md').",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"pattern"},
			"properties": map[string]any{
				"pattern":   map[string]any{"type": "string"},
				"drive_id":  map[string]any{"type": "string"},
				"folder_id": map[string]any{"type": "string"},
				"limit":     map[string]any{"type": "number"},
			},
		},
	},
	{
		"name":        "grep_files",
		"description": "Search text/regex across files in an OpenDrive drive.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"pattern"},
			"properties": map[string]any{
				"pattern":        map[string]any{"type": "string"},
				"drive_id":       map[string]any{"type": "string"},
				"glob":           map[string]any{"type": "string"},
				"regex":          map[string]any{"type": "boolean"},
				"case_sensitive": map[string]any{"type": "boolean"},
				"limit":          map[string]any{"type": "number"},
			},
		},
	},
	{
		"name":        "read_file",
		"description": "Read a file's text lines (with optional start_line, line_count, revision) or set view='markdown' to extract Markdown from PDF/DOCX/XLSX/HTML.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"document_id"},
			"properties": map[string]any{
				"document_id": map[string]any{"type": "string"},
				"drive_id":    map[string]any{"type": "string"},
				"start_line":  map[string]any{"type": "number"},
				"line_count":  map[string]any{"type": "number"},
				"revision":    map[string]any{"type": "number"},
				"view":        map[string]any{"type": "string", "enum": []string{"text", "markdown"}},
			},
		},
	},
	{
		"name":        "write_file",
		"description": "Create or update a file with optimistic concurrency and 3-way merge safety.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"path", "content"},
			"properties": map[string]any{
				"path":              map[string]any{"type": "string"},
				"content":           map[string]any{"type": "string"},
				"drive_id":          map[string]any{"type": "string"},
				"expected_revision": map[string]any{"type": "number"},
				"summary":           map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "edit_file",
		"description": "Apply targeted text replacement (old_text -> new_text) with 3-way merge safety.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"document_id", "old_text", "new_text"},
			"properties": map[string]any{
				"document_id":       map[string]any{"type": "string"},
				"old_text":          map[string]any{"type": "string"},
				"new_text":          map[string]any{"type": "string"},
				"replace_all":       map[string]any{"type": "boolean"},
				"drive_id":          map[string]any{"type": "string"},
				"expected_revision": map[string]any{"type": "number"},
				"summary":           map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "delete_file",
		"description": "Soft-delete a file (restorable for 1 hour).",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"document_id"},
			"properties": map[string]any{
				"document_id": map[string]any{"type": "string"},
				"drive_id":    map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "restore_file",
		"description": "Restore a soft-deleted file within its restore window.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"document_id"},
			"properties": map[string]any{
				"document_id": map[string]any{"type": "string"},
				"drive_id":    map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "list_revisions",
		"description": "List revision history of a file.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"document_id"},
			"properties": map[string]any{
				"document_id": map[string]any{"type": "string"},
				"drive_id":    map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "create_sandbox_token",
		"description": "Mint a short-lived, drive/folder-scoped sandbox token for containers or sub-agents.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"drive_id":      map[string]any{"type": "string"},
				"folder_prefix": map[string]any{"type": "string"},
				"name":          map[string]any{"type": "string"},
				"access":        map[string]any{"type": "string", "enum": []string{"read", "read_write"}},
				"ttl_seconds":   map[string]any{"type": "number"},
			},
		},
	},
	{
		"name":        "semantic_search",
		"description": "Run hybrid semantic + BM25 search across documents in an OpenDrive drive.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"query"},
			"properties": map[string]any{
				"query":         map[string]any{"type": "string"},
				"drive_id":      map[string]any{"type": "string"},
				"folder_prefix": map[string]any{"type": "string"},
				"limit":         map[string]any{"type": "number"},
			},
		},
	},
	{
		"name":        "create_snapshot",
		"description": "Create a point-in-time snapshot of an OpenDrive drive.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"name"},
			"properties": map[string]any{
				"name":        map[string]any{"type": "string"},
				"description": map[string]any{"type": "string"},
				"drive_id":    map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "list_snapshots",
		"description": "List point-in-time snapshots of an OpenDrive drive.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"drive_id": map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "restore_snapshot",
		"description": "Restore an OpenDrive drive to a previously captured snapshot.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"snapshot_id"},
			"properties": map[string]any{
				"snapshot_id": map[string]any{"type": "string"},
				"drive_id":    map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "acquire_lease",
		"description": "Acquire an advisory edit lease on a file path to coordinate concurrent agents.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"path"},
			"properties": map[string]any{
				"path":        map[string]any{"type": "string"},
				"intent":      map[string]any{"type": "string"},
				"ttl_seconds": map[string]any{"type": "number"},
				"drive_id":    map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "release_lease",
		"description": "Release an active edit lease on a file path.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"path"},
			"properties": map[string]any{
				"path":     map[string]any{"type": "string"},
				"drive_id": map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "list_leases",
		"description": "List active file edit leases in an OpenDrive drive.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"drive_id": map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "orient",
		"description": "Fast single-call drive orientation: returns repository tree, relevant files, symbol matches, active leases, and blackboard context.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"drive_id": map[string]any{"type": "string"},
				"query":    map[string]any{"type": "string"},
				"symbols":  map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
				"limit":    map[string]any{"type": "number"},
			},
		},
	},
	{
		"name":        "find_files",
		"description": "Fuzzy file-path finder across an OpenDrive drive.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"query"},
			"properties": map[string]any{
				"query":    map[string]any{"type": "string"},
				"drive_id": map[string]any{"type": "string"},
				"limit":    map[string]any{"type": "number"},
			},
		},
	},
	{
		"name":        "multi_grep",
		"description": "Execute multiple grep patterns in a single round-trip with optional glob filter and token budget.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"queries"},
			"properties": map[string]any{
				"queries":    map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
				"drive_id":   map[string]any{"type": "string"},
				"path_glob":  map[string]any{"type": "string"},
				"limit":      map[string]any{"type": "number"},
				"max_tokens": map[string]any{"type": "number"},
			},
		},
	},
	{
		"name":        "read_batch",
		"description": "Batch-read multiple files or line ranges in a single round-trip with an optional token budget.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"items"},
			"properties": map[string]any{
				"items":      map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
				"drive_id":   map[string]any{"type": "string"},
				"max_tokens": map[string]any{"type": "number"},
			},
		},
	},
	{
		"name":        "apply_changeset",
		"description": "Apply a multi-file atomic changeset (create, write, edit, delete ops) in a single round-trip.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"ops"},
			"properties": map[string]any{
				"summary":  map[string]any{"type": "string"},
				"ops":      map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
				"drive_id": map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "outline",
		"description": "Extract structural outline (headings, symbols, functions, classes) for a file without reading its full contents.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"document_id"},
			"properties": map[string]any{
				"document_id": map[string]any{"type": "string"},
				"drive_id":    map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "artifact_list_repos",
		"description": "List Cloudflare Artifacts Git repositories linked to the workspace.",
		"inputSchema": map[string]any{
			"type":       "object",
			"properties": map[string]any{},
		},
	},
	{
		"name":        "artifact_fork",
		"description": "Fork an Artifacts repository for isolated agent work or branching.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"repo_name"},
			"properties": map[string]any{
				"repo_name": map[string]any{"type": "string"},
				"fork_name": map[string]any{"type": "string"},
				"title":     map[string]any{"type": "string"},
				"drive_id":  map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "blackboard_get",
		"description": "Read shared multiplayer blackboard entries for a drive.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"drive_id": map[string]any{"type": "string"},
				"key":      map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "blackboard_set",
		"description": "Write or update a shared multiplayer blackboard key on a drive.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"key", "value"},
			"properties": map[string]any{
				"key":      map[string]any{"type": "string"},
				"value":    map[string]any{},
				"category": map[string]any{"type": "string"},
				"drive_id": map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "list_comments",
		"description": "List review comment threads in a drive, optionally filtered by file path.",
		"inputSchema": map[string]any{
			"type": "object",
			"properties": map[string]any{
				"drive_id": map[string]any{"type": "string"},
				"path":     map[string]any{"type": "string"},
			},
		},
	},
	{
		"name":        "reply_comment",
		"description": "Post a reply to an existing comment thread on a drive.",
		"inputSchema": map[string]any{
			"type":     "object",
			"required": []string{"thread_id", "body"},
			"properties": map[string]any{
				"thread_id": map[string]any{"type": "string"},
				"body":      map[string]any{"type": "string"},
				"drive_id":  map[string]any{"type": "string"},
			},
		},
	},
}

var resourceDefinitions = []map[string]any{
	{
		"uri":         "opendrive://drive/map",
		"name":        "OpenDrive Map",
		"description": "Live orientation map of the default drive from /v1/drives/default/orient.",
		"mimeType":    "application/json",
	},
	{
		"uri":         "opendrive://drive/agents-guide",
		"name":        "OpenDrive Agents Guide",
		"description": "Agent instructions and orientation guide for the default drive from /v1/drives/default/orient.",
		"mimeType":    "text/markdown",
	},
}

// ServeStdio runs the OpenDrive MCP server over stdin/stdout (logs strictly to stderr).
func ServeStdio(ctx context.Context, api *client.Client, in io.Reader, out io.Writer) error {
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
	enc := json.NewEncoder(out)

	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var req rpcRequest
		if err := json.Unmarshal(line, &req); err != nil {
			fmt.Fprintf(os.Stderr, "[opendrive-mcp] invalid JSON-RPC: %v\n", err)
			continue
		}

		// Notifications without ID do not expect a response
		if len(req.ID) == 0 && req.Method == "notifications/initialized" {
			continue
		}

		resp := handleRPC(ctx, api, req)
		if len(req.ID) == 0 {
			continue
		}
		if err := enc.Encode(resp); err != nil {
			return err
		}
	}
	return scanner.Err()
}

func handleRPC(ctx context.Context, api *client.Client, req rpcRequest) rpcResponse {
	switch req.Method {
	case "initialize":
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": "2025-03-26",
				"capabilities": map[string]any{
					"tools":     map[string]any{},
					"resources": map[string]any{},
				},
				"serverInfo": map[string]any{"name": "opendrive-mcp", "version": "0.1.0"},
			},
		}
	case "ping":
		return rpcResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}}
	case "resources/list":
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{"resources": resourceDefinitions},
		}
	case "resources/read":
		var params struct {
			URI string `json:"uri"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil || params.URI == "" {
			return rpcResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &rpcError{Code: -32602, Message: "invalid resource read params"},
			}
		}
		return readResource(ctx, api, req.ID, params.URI)
	case "tools/list":
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{"tools": toolDefinitions},
		}
	case "tools/call":
		var params struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return rpcResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Error:   &rpcError{Code: -32602, Message: "invalid tool call params"},
			}
		}
		return callTool(ctx, api, req.ID, params.Name, params.Arguments)
	default:
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Error:   &rpcError{Code: -32601, Message: "method not found: " + req.Method},
		}
	}
}

func strArg(args map[string]any, key string) string {
	if args == nil {
		return ""
	}
	if v, ok := args[key]; ok && v != nil {
		return fmt.Sprintf("%v", v)
	}
	return ""
}

func intArg(args map[string]any, key string) int {
	if args == nil {
		return 0
	}
	if v, ok := args[key]; ok && v != nil {
		switch t := v.(type) {
		case float64:
			return int(t)
		case int:
			return t
		case string:
			n, _ := strconv.Atoi(t)
			return n
		}
	}
	return 0
}

func callTool(ctx context.Context, api *client.Client, id json.RawMessage, name string, args map[string]any) rpcResponse {
	drive := strArg(args, "drive_id")
	if drive == "" {
		drive = api.DefaultDrive
	}
	driveEsc := url.PathEscape(drive)

	var status int
	var body []byte
	var err error

	switch name {
	case "list_drives":
		status, body, err = api.RawRequest(ctx, "GET", "/v1/drives", nil)
	case "list_files":
		q := url.Values{}
		if v := strArg(args, "folder_id"); v != "" {
			q.Set("folder_id", v)
		}
		if v := strArg(args, "prefix"); v != "" {
			q.Set("prefix", v)
		}
		if n := intArg(args, "limit"); n > 0 {
			q.Set("limit", strconv.Itoa(n))
		}
		status, body, err = api.RawRequest(ctx, "GET", fmt.Sprintf("/v1/drives/%s/files?%s", driveEsc, q.Encode()), nil)
	case "glob_files":
		q := url.Values{"pattern": {strArg(args, "pattern")}}
		if v := strArg(args, "folder_id"); v != "" {
			q.Set("folder_id", v)
		}
		if n := intArg(args, "limit"); n > 0 {
			q.Set("limit", strconv.Itoa(n))
		}
		status, body, err = api.RawRequest(ctx, "GET", fmt.Sprintf("/v1/drives/%s/files/glob?%s", driveEsc, q.Encode()), nil)
	case "grep_files":
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files/grep", driveEsc), args)
	case "read_file":
		if strings.EqualFold(strArg(args, "view"), "markdown") {
			res, mdErr := api.ReadMarkdown(ctx, drive, strArg(args, "document_id"))
			if mdErr != nil {
				err = mdErr
			} else {
				body, err = json.Marshal(res)
				status = 200
			}
			break
		}
		docID := url.PathEscape(strArg(args, "document_id"))
		q := url.Values{}
		if n := intArg(args, "start_line"); n > 0 {
			q.Set("start_line", strconv.Itoa(n))
		}
		if n := intArg(args, "line_count"); n > 0 {
			q.Set("line_count", strconv.Itoa(n))
		}
		if n := intArg(args, "revision"); n > 0 {
			q.Set("revision", strconv.Itoa(n))
		}
		status, body, err = api.RawRequest(ctx, "GET", fmt.Sprintf("/v1/drives/%s/files/%s/content?%s", driveEsc, docID, q.Encode()), nil)
	case "write_file":
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files", driveEsc), args)
	case "edit_file":
		docID := url.PathEscape(strArg(args, "document_id"))
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files/%s/edit", driveEsc, docID), args)
	case "delete_file":
		docID := url.PathEscape(strArg(args, "document_id"))
		status, body, err = api.RawRequest(ctx, "DELETE", fmt.Sprintf("/v1/drives/%s/files/%s", driveEsc, docID), nil)
	case "restore_file":
		docID := url.PathEscape(strArg(args, "document_id"))
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files/%s/restore", driveEsc, docID), nil)
	case "list_revisions":
		docID := url.PathEscape(strArg(args, "document_id"))
		status, body, err = api.RawRequest(ctx, "GET", fmt.Sprintf("/v1/drives/%s/files/%s/revisions", driveEsc, docID), nil)
	case "create_sandbox_token":
		status, body, err = api.RawRequest(ctx, "POST", "/v1/sandbox-tokens", args)
	case "semantic_search":
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files/semantic-search", driveEsc), args)
	case "create_snapshot":
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/snapshots", driveEsc), args)
	case "list_snapshots":
		status, body, err = api.RawRequest(ctx, "GET", fmt.Sprintf("/v1/drives/%s/snapshots", driveEsc), nil)
	case "restore_snapshot":
		snapID := url.PathEscape(strArg(args, "snapshot_id"))
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/snapshots/%s/restore", driveEsc, snapID), nil)
	case "acquire_lease":
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/leases", driveEsc), args)
	case "release_lease":
		q := url.Values{"path": {strArg(args, "path")}}
		status, body, err = api.RawRequest(ctx, "DELETE", fmt.Sprintf("/v1/drives/%s/leases?%s", driveEsc, q.Encode()), nil)
	case "list_leases":
		status, body, err = api.RawRequest(ctx, "GET", fmt.Sprintf("/v1/drives/%s/leases", driveEsc), nil)
	case "orient":
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/orient", driveEsc), args)
	case "find_files":
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/find-files", driveEsc), args)
	case "multi_grep":
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/multi-grep", driveEsc), args)
	case "read_batch":
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files/read-batch", driveEsc), args)
	case "apply_changeset":
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/files/changeset", driveEsc), args)
	case "outline":
		docID := url.PathEscape(strArg(args, "document_id"))
		status, body, err = api.RawRequest(ctx, "GET", fmt.Sprintf("/v1/drives/%s/files/%s/outline", driveEsc, docID), nil)
	case "artifact_list_repos":
		status, body, err = api.RawRequest(ctx, "GET", "/v1/artifacts/repos", nil)
	case "artifact_fork":
		repoName := strArg(args, "repo_name")
		if repoName == "" {
			repoName = strArg(args, "name")
		}
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/artifacts/repos/%s/fork", url.PathEscape(repoName)), args)
	case "blackboard_get":
		endpoint := fmt.Sprintf("/v1/drives/%s/blackboard", driveEsc)
		if key := strArg(args, "key"); key != "" {
			q := url.Values{"key": {key}}
			endpoint += "?" + q.Encode()
		}
		status, body, err = api.RawRequest(ctx, "GET", endpoint, nil)
	case "blackboard_set":
		key := url.PathEscape(strArg(args, "key"))
		status, body, err = api.RawRequest(ctx, "PUT", fmt.Sprintf("/v1/drives/%s/blackboard/%s", driveEsc, key), args)
	case "list_comments":
		endpoint := fmt.Sprintf("/v1/drives/%s/comments", driveEsc)
		if p := strArg(args, "path"); p != "" {
			q := url.Values{"path": {p}}
			endpoint += "?" + q.Encode()
		}
		status, body, err = api.RawRequest(ctx, "GET", endpoint, nil)
	case "reply_comment":
		threadID := strArg(args, "thread_id")
		if threadID == "" {
			threadID = strArg(args, "id")
		}
		status, body, err = api.RawRequest(ctx, "POST", fmt.Sprintf("/v1/drives/%s/comments/%s/reply", driveEsc, url.PathEscape(threadID)), args)
	default:
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      id,
			Error:   &rpcError{Code: -32601, Message: "unknown tool: " + name},
		}
	}

	if err != nil {
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      id,
			Result: map[string]any{
				"content": []map[string]any{{"type": "text", "text": err.Error()}},
				"isError": true,
			},
		}
	}

	return rpcResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result: map[string]any{
			"content": []map[string]any{{"type": "text", "text": string(body)}},
			"isError": status >= 400,
		},
	}
}

func readResource(ctx context.Context, api *client.Client, id json.RawMessage, uri string) rpcResponse {
	switch uri {
	case "opendrive://drive/map", "opendrive://drive/agents-guide":
		status, body, err := api.RawRequest(ctx, "POST", "/v1/drives/default/orient", map[string]any{})
		if err != nil {
			return rpcResponse{
				JSONRPC: "2.0",
				ID:      id,
				Error:   &rpcError{Code: -32603, Message: err.Error()},
			}
		}
		if status >= 400 {
			return rpcResponse{
				JSONRPC: "2.0",
				ID:      id,
				Error:   &rpcError{Code: -32603, Message: fmt.Sprintf("orient failed (%d): %s", status, string(body))},
			}
		}
		if uri == "opendrive://drive/map" {
			return rpcResponse{
				JSONRPC: "2.0",
				ID:      id,
				Result: map[string]any{
					"contents": []map[string]any{
						{
							"uri":      uri,
							"mimeType": "application/json",
							"text":     string(body),
						},
					},
				},
			}
		}

		guideText := "# OpenDrive Agents Guide\n\n```json\n" + string(body) + "\n```\n"
		var parsed map[string]any
		if json.Unmarshal(body, &parsed) == nil {
			for _, k := range []string{"agents_guide", "agents_md", "guide", "instructions"} {
				if s, ok := parsed[k].(string); ok && strings.TrimSpace(s) != "" {
					guideText = s
					break
				}
			}
		}
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      id,
			Result: map[string]any{
				"contents": []map[string]any{
					{
						"uri":      uri,
						"mimeType": "text/markdown",
						"text":     guideText,
					},
				},
			},
		}
	default:
		return rpcResponse{
			JSONRPC: "2.0",
			ID:      id,
			Error:   &rpcError{Code: -32602, Message: "unknown resource URI: " + uri},
		}
	}
}
