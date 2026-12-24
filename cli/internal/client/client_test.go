package client

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestNewClientEndpoints(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/team/files/semantic-search":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"echo": body})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/team/files/doc_1/content" && r.URL.Query().Get("view") == "markdown":
			_, _ = w.Write([]byte(`{"markdown":"# Hello"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/team/snapshots":
			_, _ = w.Write([]byte(`{"snapshots":[]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/team/snapshots":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"snapshot": body})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/team/snapshots/snap_9/restore":
			_, _ = w.Write([]byte(`{"restored":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/team/leases":
			_, _ = w.Write([]byte(`{"leases":[]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/team/leases":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"lease": body})
		case r.Method == http.MethodDelete && r.URL.Path == "/v1/drives/team/leases" && r.URL.Query().Get("path") == "docs/a.md":
			_, _ = w.Write([]byte(`{"released":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := New(srv.URL, "od_key", "default")
	ctx := context.Background()

	if res, err := c.SemanticSearch(ctx, "team", "deploy", "docs/", 10); err != nil || res["echo"] == nil {
		t.Fatalf("SemanticSearch failed: res=%v err=%v", res, err)
	}
	if res, err := c.ReadMarkdown(ctx, "team", "doc_1"); err != nil || res["markdown"] != "# Hello" {
		t.Fatalf("ReadMarkdown failed: res=%v err=%v", res, err)
	}
	if res, err := c.ListSnapshots(ctx, "team"); err != nil || res["snapshots"] == nil {
		t.Fatalf("ListSnapshots failed: res=%v err=%v", res, err)
	}
	if res, err := c.CreateSnapshot(ctx, "team", "v1", "initial"); err != nil || res["snapshot"] == nil {
		t.Fatalf("CreateSnapshot failed: res=%v err=%v", res, err)
	}
	if res, err := c.RestoreSnapshot(ctx, "team", "snap_9"); err != nil || res["restored"] != true {
		t.Fatalf("RestoreSnapshot failed: res=%v err=%v", res, err)
	}
	if res, err := c.ListLeases(ctx, "team"); err != nil || res["leases"] == nil {
		t.Fatalf("ListLeases failed: res=%v err=%v", res, err)
	}
	if res, err := c.AcquireLease(ctx, "team", "docs/a.md", "refactor", 120); err != nil || res["lease"] == nil {
		t.Fatalf("AcquireLease failed: res=%v err=%v", res, err)
	}
	if res, err := c.ReleaseLease(ctx, "team", "docs/a.md"); err != nil || res["released"] != true {
		t.Fatalf("ReleaseLease failed: res=%v err=%v", res, err)
	}
}

func TestSpeedMultiplayerAndArtifactsClientMethods(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/team/files/doc_42":
			_, _ = w.Write([]byte(`{"file":{"document_id":"doc_42","path":"src/app.go","revision":3,"sha256":"abc"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/team/orient":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"orient": body})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/team/find-files":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"found": body})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/team/multi-grep":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"multi": body})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/team/files/read-batch":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"batch": body})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/team/files/changeset":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"changeset": body})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/team/files/doc_42/outline":
			_, _ = w.Write([]byte(`{"symbols":[{"name":"main"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/artifacts/repos":
			_, _ = w.Write([]byte(`{"repos":[]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/artifacts/repos":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"repo": body})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/artifacts/repos/core/fork":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"fork": body})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/team/blackboard":
			_, _ = w.Write([]byte(`{"entries":[]}`))
		case r.Method == http.MethodPut && r.URL.Path == "/v1/drives/team/blackboard/status":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"entry": body})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/drives/team/comments" && r.URL.Query().Get("path") == "src/app.go":
			_, _ = w.Write([]byte(`{"threads":[]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/drives/team/comments/thr_7/reply":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{"reply": body})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := New(srv.URL, "od_key", "default")
	ctx := context.Background()

	if f, err := c.GetFile(ctx, "team", "doc_42"); err != nil || f.DocumentID != "doc_42" || f.Revision != 3 {
		t.Fatalf("GetFile failed: f=%+v err=%v", f, err)
	}
	if res, err := c.Orient(ctx, "team", "auth", []string{"Login"}, 10); err != nil || res["orient"] == nil {
		t.Fatalf("Orient failed: res=%v err=%v", res, err)
	}
	if res, err := c.FindFiles(ctx, "team", "app", 20); err != nil || res["found"] == nil {
		t.Fatalf("FindFiles failed: res=%v err=%v", res, err)
	}
	if res, err := c.MultiGrep(ctx, "team", []string{"foo", "bar"}, "**/*.go", 50, 4000); err != nil || res["multi"] == nil {
		t.Fatalf("MultiGrep failed: res=%v err=%v", res, err)
	}
	if res, err := c.ReadBatch(ctx, "team", []map[string]any{{"document_id": "doc_42"}}, 4000); err != nil || res["batch"] == nil {
		t.Fatalf("ReadBatch failed: res=%v err=%v", res, err)
	}
	if res, err := c.ApplyChangeset(ctx, "team", "refactor", []map[string]any{{"op": "write", "path": "a.txt", "content": "x"}}); err != nil || res["changeset"] == nil {
		t.Fatalf("ApplyChangeset failed: res=%v err=%v", res, err)
	}
	if res, err := c.Outline(ctx, "team", "doc_42"); err != nil || res["symbols"] == nil {
		t.Fatalf("Outline failed: res=%v err=%v", res, err)
	}
	if res, err := c.ListArtifactRepos(ctx); err != nil || res["repos"] == nil {
		t.Fatalf("ListArtifactRepos failed: res=%v err=%v", res, err)
	}
	if res, err := c.CreateArtifactRepo(ctx, "core", "main repo", "team"); err != nil || res["repo"] == nil {
		t.Fatalf("CreateArtifactRepo failed: res=%v err=%v", res, err)
	}
	if res, err := c.ForkArtifactRepo(ctx, "core", "core-fork", "agent task", "team"); err != nil || res["fork"] == nil {
		t.Fatalf("ForkArtifactRepo failed: res=%v err=%v", res, err)
	}
	if res, err := c.ListBlackboard(ctx, "team"); err != nil || res["entries"] == nil {
		t.Fatalf("ListBlackboard failed: res=%v err=%v", res, err)
	}
	if res, err := c.SetBlackboard(ctx, "team", "status", "progress", map[string]any{"done": true}); err != nil || res["entry"] == nil {
		t.Fatalf("SetBlackboard failed: res=%v err=%v", res, err)
	}
	if res, err := c.ListComments(ctx, "team", "src/app.go"); err != nil || res["threads"] == nil {
		t.Fatalf("ListComments failed: res=%v err=%v", res, err)
	}
	if res, err := c.ReplyComment(ctx, "team", "thr_7", "Fixed!"); err != nil || res["reply"] == nil {
		t.Fatalf("ReplyComment failed: res=%v err=%v", res, err)
	}
}
