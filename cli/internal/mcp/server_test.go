package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mrdulasolutions/OpenDrive/cli/internal/client"
)

func TestServeStdioInitializeAndToolsList(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives":
			_, _ = w.Write([]byte(`{"drives":[{"id":"drv_1","name":"Shared","slug":"shared"}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/files/semantic-search":
			_, _ = w.Write([]byte(`{"hits":[{"path":"docs/auth.md","score":0.92}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/files/doc_pdf/content" && r.URL.Query().Get("view") == "markdown":
			_, _ = w.Write([]byte(`{"document_id":"doc_pdf","view":"markdown","markdown":"# Extracted PDF"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/snapshots":
			_, _ = w.Write([]byte(`{"snapshot":{"id":"snap_1","name":"pre-release"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/snapshots/snap_1/restore":
			_, _ = w.Write([]byte(`{"restored":true,"snapshot_id":"snap_1"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/snapshots":
			_, _ = w.Write([]byte(`{"snapshots":[{"id":"snap_1"}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/leases":
			_, _ = w.Write([]byte(`{"lease":{"path":"docs/auth.md","intent":"editing"}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/leases":
			_, _ = w.Write([]byte(`{"leases":[{"path":"docs/auth.md"}]}`))
		case r.Method == http.MethodDelete && r.URL.Path == "/v1/drives/default/leases" && r.URL.Query().Get("path") == "docs/auth.md":
			_, _ = w.Write([]byte(`{"released":true,"path":"docs/auth.md"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/orient":
			_, _ = w.Write([]byte(`{"drive_id":"default","tree":["README.md","src/main.go"],"agents_guide":"# Workspace Agents Guide\nFollow conventions."}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/find-files":
			_, _ = w.Write([]byte(`{"files":[{"path":"src/main.go","score":0.98}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/multi-grep":
			_, _ = w.Write([]byte(`{"results":[{"query":"ServeStdio","matches":1}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/files/read-batch":
			_, _ = w.Write([]byte(`{"items":[{"path":"README.md","text":"# OpenDrive"}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/files/changeset":
			_, _ = w.Write([]byte(`{"applied":true,"ops_count":1}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/files/doc_code/outline":
			_, _ = w.Write([]byte(`{"document_id":"doc_code","symbols":[{"name":"ServeStdio","kind":"func"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/artifacts/repos":
			_, _ = w.Write([]byte(`{"repos":[{"name":"opendrive-core"}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/artifacts/repos/opendrive-core/fork":
			_, _ = w.Write([]byte(`{"fork":{"name":"opendrive-agent-1"}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/blackboard":
			_, _ = w.Write([]byte(`{"entries":[{"key":"plan","value":"v2"}]}`))
		case r.Method == http.MethodPut && r.URL.Path == "/v1/drives/default/blackboard/plan":
			_, _ = w.Write([]byte(`{"updated":true,"key":"plan"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/default/comments" && r.URL.Query().Get("path") == "docs/auth.md":
			_, _ = w.Write([]byte(`{"threads":[{"id":"thr_1","path":"docs/auth.md"}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/default/comments/thr_1/reply":
			_, _ = w.Write([]byte(`{"replied":true,"thread_id":"thr_1"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	api := client.New(srv.URL, "od_key_test", "default")
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_drives","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"semantic_search","arguments":{"query":"auth flow","limit":5}}}`,
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"read_file","arguments":{"document_id":"doc_pdf","view":"markdown"}}}`,
		`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"create_snapshot","arguments":{"name":"pre-release","description":"before deploy"}}}`,
		`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"list_snapshots","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"restore_snapshot","arguments":{"snapshot_id":"snap_1"}}}`,
		`{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"acquire_lease","arguments":{"path":"docs/auth.md","intent":"editing","ttl_seconds":120}}}`,
		`{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"list_leases","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"release_lease","arguments":{"path":"docs/auth.md"}}}`,
		`{"jsonrpc":"2.0","id":12,"method":"resources/list"}`,
		`{"jsonrpc":"2.0","id":13,"method":"resources/read","params":{"uri":"opendrive://drive/map"}}`,
		`{"jsonrpc":"2.0","id":14,"method":"resources/read","params":{"uri":"opendrive://drive/agents-guide"}}`,
		`{"jsonrpc":"2.0","id":15,"method":"tools/call","params":{"name":"orient","arguments":{"query":"mcp"}}}`,
		`{"jsonrpc":"2.0","id":16,"method":"tools/call","params":{"name":"find_files","arguments":{"query":"main"}}}`,
		`{"jsonrpc":"2.0","id":17,"method":"tools/call","params":{"name":"multi_grep","arguments":{"queries":["ServeStdio"]}}}`,
		`{"jsonrpc":"2.0","id":18,"method":"tools/call","params":{"name":"read_batch","arguments":{"items":[{"document_id":"README.md"}]}}}`,
		`{"jsonrpc":"2.0","id":19,"method":"tools/call","params":{"name":"apply_changeset","arguments":{"summary":"update","ops":[{"op":"write","path":"a.txt","content":"hi"}]}}}`,
		`{"jsonrpc":"2.0","id":20,"method":"tools/call","params":{"name":"outline","arguments":{"document_id":"doc_code"}}}`,
		`{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"artifact_list_repos","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":22,"method":"tools/call","params":{"name":"artifact_fork","arguments":{"repo_name":"opendrive-core","fork_name":"opendrive-agent-1"}}}`,
		`{"jsonrpc":"2.0","id":23,"method":"tools/call","params":{"name":"blackboard_get","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":24,"method":"tools/call","params":{"name":"blackboard_set","arguments":{"key":"plan","value":"v2","category":"status"}}}`,
		`{"jsonrpc":"2.0","id":25,"method":"tools/call","params":{"name":"list_comments","arguments":{"path":"docs/auth.md"}}}`,
		`{"jsonrpc":"2.0","id":26,"method":"tools/call","params":{"name":"reply_comment","arguments":{"thread_id":"thr_1","body":"LGTM"}}}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	if err := ServeStdio(context.Background(), api, strings.NewReader(input), &out); err != nil {
		t.Fatalf("ServeStdio error: %v", err)
	}

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 26 {
		t.Fatalf("expected 26 JSON-RPC responses (notification skipped), got %d: %s", len(lines), out.String())
	}

	// Verify initialize advertises resources capability
	if !strings.Contains(lines[0], `"resources":{}`) {
		t.Fatalf("expected initialize to advertise resources capability, got: %s", lines[0])
	}

	// Verify tools/list advertises all expected tools including new ones
	var listResp struct {
		ID     int `json:"id"`
		Result struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(lines[1]), &listResp); err != nil {
		t.Fatalf("unmarshal tools/list: %v", err)
	}
	advertised := make(map[string]bool)
	for _, tool := range listResp.Result.Tools {
		advertised[tool.Name] = true
	}
	requiredTools := []string{
		"list_drives", "list_files", "glob_files", "grep_files", "read_file",
		"write_file", "edit_file", "delete_file", "restore_file", "list_revisions",
		"create_sandbox_token",
		"semantic_search", "create_snapshot", "list_snapshots", "restore_snapshot",
		"acquire_lease", "release_lease", "list_leases",
		"orient", "find_files", "multi_grep", "read_batch", "apply_changeset", "outline",
		"artifact_list_repos", "artifact_fork",
		"blackboard_get", "blackboard_set", "list_comments", "reply_comment",
	}
	for _, name := range requiredTools {
		if !advertised[name] {
			t.Fatalf("expected tool %q to be advertised in tools/list", name)
		}
	}

	// Verify resources/list advertises opendrive://drive/map and opendrive://drive/agents-guide
	var resListResp struct {
		ID     int `json:"id"`
		Result struct {
			Resources []struct {
				URI string `json:"uri"`
			} `json:"resources"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(lines[11]), &resListResp); err != nil {
		t.Fatalf("unmarshal resources/list: %v", err)
	}
	resURIs := make(map[string]bool)
	for _, r := range resListResp.Result.Resources {
		resURIs[r.URI] = true
	}
	for _, uri := range []string{"opendrive://drive/map", "opendrive://drive/agents-guide"} {
		if !resURIs[uri] {
			t.Fatalf("expected resource %q in resources/list, got: %s", uri, lines[11])
		}
	}

	// Verify resources/read responses
	if !strings.Contains(lines[12], `"uri":"opendrive://drive/map"`) || !strings.Contains(lines[12], "src/main.go") {
		t.Fatalf("unexpected resources/read for map: %s", lines[12])
	}
	if !strings.Contains(lines[13], `"uri":"opendrive://drive/agents-guide"`) || !strings.Contains(lines[13], "Workspace Agents Guide") {
		t.Fatalf("unexpected resources/read for agents-guide: %s", lines[13])
	}

	assertCallContains := func(lineIdx int, substr string) {
		t.Helper()
		var resp struct {
			ID     int `json:"id"`
			Result struct {
				IsError bool `json:"isError"`
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"result"`
		}
		if err := json.Unmarshal([]byte(lines[lineIdx]), &resp); err != nil {
			t.Fatalf("unmarshal response line %d: %v", lineIdx, err)
		}
		if resp.Result.IsError || len(resp.Result.Content) == 0 || !strings.Contains(resp.Result.Content[0].Text, substr) {
			t.Fatalf("unexpected tools/call response on line %d (want %q): %s", lineIdx, substr, lines[lineIdx])
		}
	}

	assertCallContains(2, "drv_1")
	assertCallContains(3, "docs/auth.md")
	assertCallContains(4, "Extracted PDF")
	assertCallContains(5, "snap_1")
	assertCallContains(6, "snap_1")
	assertCallContains(7, `"restored":true`)
	assertCallContains(8, "editing")
	assertCallContains(9, "docs/auth.md")
	assertCallContains(10, `"released":true`)
	assertCallContains(14, "src/main.go")
	assertCallContains(15, "src/main.go")
	assertCallContains(16, "ServeStdio")
	assertCallContains(17, "OpenDrive")
	assertCallContains(18, `"applied":true`)
	assertCallContains(19, "ServeStdio")
	assertCallContains(20, "opendrive-core")
	assertCallContains(21, "opendrive-agent-1")
	assertCallContains(22, "plan")
	assertCallContains(23, `"updated":true`)
	assertCallContains(24, "thr_1")
	assertCallContains(25, `"replied":true`)
}
