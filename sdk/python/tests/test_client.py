from __future__ import annotations

import asyncio
import http.server
import json
import threading
import unittest
import urllib.parse
from typing import Any, Dict, List, Tuple

from opendrive import (
    AsyncOpenDrive,
    LeaseHeldError,
    OpenDrive,
    ProtectedFileError,
    StaleVersionError,
)


class _MockHandler(http.server.BaseHTTPRequestHandler):
    recorded: List[Tuple[str, str, Dict[str, Any]]] = []

    def log_message(self, format: str, *args: object) -> None:
        pass

    def _read_body(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if not length:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def _send_json(self, status: int, data: Dict[str, Any]) -> None:
        raw = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)
        self.recorded.append(("GET", self.path, {}))

        if path == "/v1/drives/default/files/glob":
            self._send_json(
                200,
                {
                    "drive_id": "drv_1",
                    "files": [
                        {
                            "document_id": "doc_1",
                            "drive_id": "drv_1",
                            "path": "policies/security.md",
                            "filename": "security.md",
                            "folder_id": "policies",
                            "format": "text/markdown",
                            "is_binary": False,
                            "size_bytes": 24,
                            "revision": 2,
                            "sha256": "abc",
                        }
                    ],
                    "next_cursor": None,
                    "complete": True,
                },
            )
            return

        if path == "/v1/drives/default/files/doc_1/content":
            if qs.get("view") == ["markdown"]:
                self._send_json(
                    200,
                    {
                        "document_id": "doc_1",
                        "path": "policies/security.md",
                        "revision": 2,
                        "extractor": "native-markdown",
                        "markdown": "# Policy\nAlways use tokens.",
                        "truncated": False,
                    },
                )
            else:
                self._send_json(
                    200,
                    {
                        "document_id": "doc_1",
                        "path": "policies/security.md",
                        "revision": 2,
                        "format": "text/markdown",
                        "size_bytes": 24,
                        "text": "# Policy\nAlways use tokens.",
                        "start_line": 1,
                        "end_line": 2,
                        "total_lines": 2,
                        "truncated": False,
                    },
                )
            return

        if path == "/v1/drives/default/files/doc_1/outline":
            self._send_json(
                200,
                {
                    "document_id": "doc_1",
                    "path": "src/auth.py",
                    "revision": 3,
                    "outline": {
                        "kind": "python",
                        "symbols": [
                            {"name": "verify_token", "kind": "function", "line": 12, "depth": 0},
                            {"name": "TokenStore", "kind": "class", "line": 40, "depth": 0},
                        ],
                        "total_lines": 88,
                    },
                },
            )
            return

        if path == "/v1/drives/default/files/doc_1/diff":
            from_rev = int(qs.get("from", ["1"])[0])
            to_rev = int(qs.get("to", ["2"])[0])
            self._send_json(
                200,
                {
                    "document_id": "doc_1",
                    "path": "policies/security.md",
                    "from_revision": from_rev,
                    "to_revision": to_rev,
                    "from_text": "# Policy\nUse keys.",
                    "to_text": "# Policy\nAlways use tokens.",
                    "is_binary": False,
                },
            )
            return

        if path == "/v1/drives/default/snapshots":
            self._send_json(
                200,
                {
                    "snapshots": [
                        {
                            "id": "snap_1",
                            "workspace_id": "ws_1",
                            "drive_id": "drv_1",
                            "name": "pre-release",
                            "description": "Before migration",
                            "file_count": 4,
                            "total_bytes": 2048,
                            "created_by": "agent-1",
                            "created_at": "2026-12-24T12:00:00Z",
                        }
                    ]
                },
            )
            return

        if path == "/v1/drives/default/leases":
            self._send_json(
                200,
                {
                    "leases": [
                        {
                            "path": "src/auth.py",
                            "actor": "agent-1",
                            "intent": "refactoring",
                            "acquired_at": "2026-12-24T12:00:00Z",
                            "expires_at": "2026-12-24T12:02:00Z",
                        }
                    ]
                },
            )
            return

        if path == "/v1/artifacts/repos":
            self._send_json(
                200,
                {
                    "repos": [
                        {
                            "id": "repo_1",
                            "name": "core-app",
                            "description": "Main repo",
                            "defaultBranch": "main",
                            "remote": "https://artifacts.example/core-app.git",
                            "drive_id": "drv_1",
                        }
                    ],
                    "total": 1,
                    "cursor": None,
                },
            )
            return

        if path == "/v1/artifacts/proposals":
            status_filter = qs.get("status", [None])[0]
            self._send_json(
                200,
                {
                    "proposals": [
                        {
                            "id": "prop_1",
                            "workspace_id": "ws_1",
                            "drive_id": "drv_1",
                            "source_repo": "core-app",
                            "fork_repo": "core-app-fork-1",
                            "title": "Add OAuth",
                            "description": "OAuth support",
                            "status": status_filter or "open",
                            "created_by": "agent-1",
                            "sandbox_status": "none",
                            "sandbox_output": "",
                            "comments": [],
                            "created_at": "2026-12-24T12:00:00Z",
                            "updated_at": "2026-12-24T12:00:00Z",
                        }
                    ]
                },
            )
            return

        if path == "/v1/drives/default/blackboard":
            self._send_json(
                200,
                {
                    "drive_id": "drv_1",
                    "entries": [
                        {
                            "key": "build-status",
                            "category": "status",
                            "value": {"ok": True, "tests": 42},
                            "updated_by": "agent-1",
                            "updated_at": "2026-12-24T12:00:00Z",
                        }
                    ],
                },
            )
            return

        if path == "/v1/drives/default/comments":
            req_path = qs.get("path", ["src/auth.py"])[0]
            self._send_json(
                200,
                {
                    "drive_id": "drv_1",
                    "threads": [
                        {
                            "id": "thr_1",
                            "drive_id": "drv_1",
                            "path": req_path,
                            "start_line": 10,
                            "end_line": 15,
                            "status": "open",
                            "messages": [
                                {
                                    "id": "msg_1",
                                    "actor": "reviewer",
                                    "body": "Check nil token",
                                    "mentions": [],
                                    "suggested_diff": None,
                                    "created_at": "2026-12-24T12:00:00Z",
                                }
                            ],
                            "suggested_diff": None,
                            "created_by": "reviewer",
                            "created_at": "2026-12-24T12:00:00Z",
                            "updated_at": "2026-12-24T12:00:00Z",
                        }
                    ],
                },
            )
            return

        if path == "/v1/drives/default/shares":
            self._send_json(
                200,
                {
                    "shares": [
                        {
                            "id": "shr_1",
                            "workspace_id": "ws_1",
                            "drive_id": "drv_1",
                            "kind": "read",
                            "document_id": "doc_1",
                            "folder_prefix": "",
                            "label": "External review",
                            "token_prefix": "od_shr_1234567",
                            "requires_password": False,
                            "allowed_email_domain": "",
                            "expires_at": "2026-12-31T12:00:00Z",
                            "max_uses": None,
                            "use_count": 1,
                            "created_by": "admin",
                            "revoked_at": None,
                            "created_at": "2026-12-24T12:00:00Z",
                        }
                    ]
                },
            )
            return

        if path == "/v1/audit-logs":
            self._send_json(
                200,
                {
                    "events": [
                        {
                            "id": "aud_1",
                            "workspace_id": "ws_1",
                            "drive_id": qs.get("drive_id", ["drv_1"])[0],
                            "actor": qs.get("actor", ["agent-1"])[0],
                            "token_type": "api_key",
                            "action": qs.get("action", ["file.write"])[0],
                            "resource_id": "doc_1",
                            "details": {"path": "policies/security.md"},
                            "created_at": "2026-12-24T12:00:00Z",
                        }
                    ]
                },
            )
            return

        self._send_json(404, {"error": "not_found", "message": f"not found: {path}"})

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        body = self._read_body()
        self.recorded.append(("POST", self.path, body))

        if path == "/v1/drives/default/files":
            if body.get("path") == "CLAUDE.md":
                self._send_json(403, {"error": "protected_file", "message": "Protected file"})
                return
            if body.get("expected_revision") == 1:
                self._send_json(
                    409,
                    {
                        "error": "stale_version",
                        "message": "Conflict",
                        "current_revision": 2,
                        "conflict_document_id": "doc_conflict",
                        "conflict_path": "notes.conflict-r2-abc.md",
                    },
                )
                return
            self._send_json(
                201,
                {
                    "file": {
                        "document_id": "doc_2",
                        "drive_id": "drv_1",
                        "path": body.get("path", "notes.md"),
                        "filename": "notes.md",
                        "folder_id": "root",
                        "format": "text/markdown",
                        "is_binary": False,
                        "size_bytes": len(body.get("content", "")),
                        "revision": 1,
                        "sha256": "def",
                    },
                    "merged": False,
                },
            )
            return

        if path == "/v1/drives/default/files/semantic-search":
            self._send_json(
                200,
                {
                    "drive_id": "drv_1",
                    "query": body.get("query", ""),
                    "mode": "hybrid-bm25",
                    "results": [
                        {
                            "document_id": "doc_1",
                            "path": "policies/security.md",
                            "chunk_index": 0,
                            "start_line": 1,
                            "end_line": 2,
                            "score": 0.94,
                            "snippet": "Always use tokens.",
                            "mode": "hybrid-bm25",
                        }
                    ],
                },
            )
            return

        if path == "/v1/drives/default/files/read-batch":
            self._send_json(
                200,
                {
                    "drive_id": "drv_1",
                    "results": [
                        {
                            "document_id": item.get("document_id", "doc_1"),
                            "path": item.get("path", "policies/security.md"),
                            "revision": 2,
                            "text": "line 1\nline 2",
                            "start_line": item.get("start_line", 1),
                            "end_line": 2,
                            "total_lines": 2,
                            "truncated": False,
                            "estimated_tokens": 5,
                        }
                        for item in body.get("items", [])
                    ],
                    "budget_truncated": False,
                },
            )
            return

        if path == "/v1/drives/default/files/changeset":
            ops = body.get("operations", [])
            self._send_json(
                200,
                {
                    "drive_id": "drv_1",
                    "summary": body.get("summary", "changeset"),
                    "applied": len(ops),
                    "results": [
                        {
                            "action": op.get("action"),
                            "path": op.get("path"),
                            "document_id": f"doc_{i + 1}",
                            "revision": 3,
                            "fuzzy_matched": False,
                        }
                        for i, op in enumerate(ops)
                    ],
                },
            )
            return

        if path == "/v1/drives/default/files/doc_1/revert":
            self._send_json(
                200,
                {
                    "file": {
                        "document_id": "doc_1",
                        "drive_id": "drv_1",
                        "path": "policies/security.md",
                        "filename": "security.md",
                        "folder_id": "policies",
                        "format": "text/markdown",
                        "is_binary": False,
                        "size_bytes": 18,
                        "revision": 3,
                        "sha256": "rev3",
                    },
                    "merged": False,
                },
            )
            return

        if path == "/v1/drives/default/orient":
            self._send_json(
                200,
                {
                    "drive_id": "drv_1",
                    "hot_files": [{"path": "src/auth.py", "document_id": "doc_1", "frecency": 9.5}],
                    "fuzzy_matches": [{"path": "src/auth.py", "score": 0.99}],
                    "symbol_hits": [{"path": "src/auth.py", "symbol": "verify_token", "line": 12}],
                    "active_leases": [],
                    "live_presence": [{"actor": "agent-2", "path": "src/auth.py", "line": 12}],
                    "blackboard": [{"key": "status", "value": "green"}],
                    "recent_events": [{"seq": 1, "type": "file.updated", "path": "src/auth.py"}],
                },
            )
            return

        if path == "/v1/drives/default/find-files":
            self._send_json(
                200,
                {
                    "drive_id": "drv_1",
                    "query": body.get("query", ""),
                    "files": [
                        {
                            "path": "src/auth.py",
                            "document_id": "doc_1",
                            "revision": 3,
                            "size_bytes": 512,
                            "score": 0.95,
                            "frecency": 8.0,
                            "is_dirty": False,
                        }
                    ],
                },
            )
            return

        if path == "/v1/drives/default/multi-grep":
            queries = body.get("queries", [])
            self._send_json(
                200,
                {
                    "drive_id": "drv_1",
                    "queries": queries,
                    "files_searched": 4,
                    "matches": [
                        {
                            "document_id": "doc_1",
                            "path": "src/auth.py",
                            "line_number": 12,
                            "line": "def verify_token(raw: str) -> bool:",
                            "matched_query": queries[0] if queries else "",
                            "enclosing_symbol": {"name": "verify_token", "kind": "function", "line": 12},
                            "context_before": [],
                            "context_after": [],
                            "frecency": 8.0,
                        }
                    ],
                    "truncated": False,
                },
            )
            return

        if path == "/v1/drives/default/snapshots":
            self._send_json(
                201,
                {
                    "snapshot": {
                        "id": "snap_2",
                        "workspace_id": "ws_1",
                        "drive_id": "drv_1",
                        "name": body.get("name", ""),
                        "description": body.get("description", ""),
                        "file_count": 5,
                        "total_bytes": 4096,
                        "created_by": "agent-1",
                        "created_at": "2026-12-24T12:05:00Z",
                    }
                },
            )
            return

        if path == "/v1/drives/default/snapshots/snap_2/restore":
            self._send_json(
                200,
                {
                    "restored": True,
                    "snapshot_id": "snap_2",
                    "files_restored": 5,
                    "files_trashed": 1,
                },
            )
            return

        if path == "/v1/drives/default/leases":
            if body.get("path") == "locked.txt":
                self._send_json(
                    409,
                    {
                        "error": "lease_held",
                        "message": "Lease held by another actor",
                        "holder": {"path": "locked.txt", "actor": "other-agent"},
                    },
                )
                return
            self._send_json(
                200,
                {
                    "lease": {
                        "path": body.get("path", ""),
                        "actor": "agent-1",
                        "intent": body.get("intent", ""),
                        "acquired_at": "2026-12-24T12:00:00Z",
                        "expires_at": "2026-12-24T12:02:00Z",
                    }
                },
            )
            return

        if path == "/v1/artifacts/repos":
            self._send_json(
                201,
                {
                    "repo": {
                        "id": "repo_2",
                        "name": body.get("name", ""),
                        "description": body.get("description", ""),
                        "defaultBranch": "main",
                        "remote": f"https://artifacts.example/{body.get('name', '')}.git",
                        "drive_id": body.get("drive_id"),
                    },
                    "token": "art_tok_123",
                    "git_clone_url": f"https://x-access-token:art_tok_123@artifacts.example/{body.get('name', '')}.git",
                },
            )
            return

        if path == "/v1/artifacts/repos/core-app/fork":
            fork_name = body.get("fork_name") or "core-app-fork-auto"
            self._send_json(
                201,
                {
                    "fork": {
                        "id": "repo_fork_1",
                        "name": fork_name,
                        "description": "",
                        "defaultBranch": "main",
                        "remote": f"https://artifacts.example/{fork_name}.git",
                        "drive_id": body.get("drive_id") or "drv_1",
                        "parent_repo_name": "core-app",
                    },
                    "token": {"id": "tok_1", "plaintext": "art_fork_tok", "scope": "write"},
                    "git_clone_url": f"https://x-access-token:art_fork_tok@artifacts.example/{fork_name}.git",
                    "proposal": {
                        "id": "prop_2",
                        "workspace_id": "ws_1",
                        "drive_id": body.get("drive_id") or "drv_1",
                        "source_repo": "core-app",
                        "fork_repo": fork_name,
                        "title": body.get("title") or f"Agent PR: {fork_name}",
                        "status": "open",
                        "sandbox_status": "none",
                        "sandbox_output": "",
                        "comments": [],
                    },
                },
            )
            return

        if path == "/v1/artifacts/repos/core-app/sync-drive":
            self._send_json(
                200,
                {
                    "synced": True,
                    "repo_name": "core-app",
                    "drive_id": body.get("drive_id"),
                    "commit_hash": "abc123def",
                    "message": body.get("message") or "sync",
                },
            )
            return

        if path == "/v1/artifacts/repos/core-app/commit":
            self._send_json(
                200,
                {
                    "committed": True,
                    "repo_name": "core-app",
                    "message": body.get("message"),
                    "files_count": len(body.get("files", [])),
                    "commit_hash": "deadbeef01",
                },
            )
            return

        if path == "/v1/artifacts/proposals/prop_2/sandbox-check":
            self._send_json(
                200,
                {
                    "proposal": {
                        "id": "prop_2",
                        "source_repo": "core-app",
                        "fork_repo": "core-app-fork-1",
                        "title": "Add OAuth",
                        "status": "open",
                        "sandbox_status": "passed",
                        "sandbox_output": "[OK] Secrets & PII scan clean.",
                        "comments": [],
                    }
                },
            )
            return

        if path == "/v1/artifacts/proposals/prop_2/merge":
            self._send_json(
                200,
                {
                    "proposal": {
                        "id": "prop_2",
                        "source_repo": "core-app",
                        "fork_repo": "core-app-fork-1",
                        "title": "Add OAuth",
                        "status": "merged",
                        "sandbox_status": "passed",
                        "sandbox_output": "[OK] Secrets & PII scan clean.",
                        "comments": [],
                    },
                    "synced_files": ["src/oauth.py"],
                    "revoked_tokens": 1,
                },
            )
            return

        if path == "/v1/drives/default/comments":
            self._send_json(
                201,
                {
                    "thread": {
                        "id": "thr_2",
                        "drive_id": "drv_1",
                        "path": body.get("path", ""),
                        "start_line": body.get("start_line", 1),
                        "end_line": body.get("end_line", 1),
                        "status": "open",
                        "messages": [
                            {
                                "id": "msg_2",
                                "actor": "agent-1",
                                "body": body.get("body", ""),
                                "mentions": [],
                                "suggested_diff": body.get("suggested_diff"),
                                "created_at": "2026-12-24T12:10:00Z",
                            }
                        ],
                        "suggested_diff": body.get("suggested_diff"),
                        "created_by": "agent-1",
                        "created_at": "2026-12-24T12:10:00Z",
                        "updated_at": "2026-12-24T12:10:00Z",
                    }
                },
            )
            return

        if path == "/v1/drives/default/comments/thr_2/reply":
            self._send_json(
                200,
                {
                    "thread": {
                        "id": "thr_2",
                        "drive_id": "drv_1",
                        "path": "src/auth.py",
                        "start_line": 10,
                        "end_line": 15,
                        "status": "open",
                        "messages": [
                            {
                                "id": "msg_2",
                                "actor": "agent-1",
                                "body": "initial",
                                "mentions": [],
                                "suggested_diff": None,
                                "created_at": "2026-12-24T12:10:00Z",
                            },
                            {
                                "id": "msg_3",
                                "actor": "agent-2",
                                "body": body.get("body", ""),
                                "mentions": [],
                                "suggested_diff": body.get("suggested_diff"),
                                "created_at": "2026-12-24T12:11:00Z",
                            },
                        ],
                        "suggested_diff": body.get("suggested_diff"),
                        "created_by": "agent-1",
                        "created_at": "2026-12-24T12:10:00Z",
                        "updated_at": "2026-12-24T12:11:00Z",
                    }
                },
            )
            return

        if path == "/v1/drives/default/shares":
            self._send_json(
                201,
                {
                    "share": {
                        "id": "shr_2",
                        "workspace_id": "ws_1",
                        "drive_id": "drv_1",
                        "kind": body.get("kind", "read"),
                        "document_id": body.get("document_id"),
                        "folder_prefix": body.get("folder_prefix", ""),
                        "label": body.get("label", ""),
                        "token_prefix": "od_shr_abcdef",
                        "requires_password": bool(body.get("password")),
                        "expires_at": "2026-12-31T12:00:00Z",
                        "use_count": 0,
                        "created_by": "admin",
                        "created_at": "2026-12-24T12:00:00Z",
                    },
                    "token": "od_shr_abcdef0123456789",
                    "share_url": "http://127.0.0.1/?share=od_shr_abcdef0123456789",
                },
            )
            return

        self._send_json(404, {"error": "not_found", "message": f"not found: {path}"})

    def do_PUT(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        body = self._read_body()
        self.recorded.append(("PUT", self.path, body))

        if path.startswith("/v1/drives/default/blackboard/"):
            key = urllib.parse.unquote(path.rsplit("/", 1)[-1])
            self._send_json(
                200,
                {
                    "entry": {
                        "key": key,
                        "category": body.get("category", "note"),
                        "value": body.get("value"),
                        "updated_by": "agent-1",
                        "updated_at": "2026-12-24T12:05:00Z",
                    }
                },
            )
            return

        self._send_json(404, {"error": "not_found", "message": f"not found: {path}"})

    def do_DELETE(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)
        self.recorded.append(("DELETE", self.path, {}))

        if path == "/v1/drives/default/snapshots/snap_2":
            self._send_json(200, {"deleted": True, "id": "snap_2"})
            return

        if path == "/v1/drives/default/leases":
            self._send_json(
                200,
                {
                    "released": True,
                    "path": qs.get("path", [""])[0],
                    "force": qs.get("force", ["false"])[0],
                },
            )
            return

        if path.startswith("/v1/drives/default/blackboard/"):
            key = urllib.parse.unquote(path.rsplit("/", 1)[-1])
            self._send_json(200, {"deleted": True, "key": key})
            return

        if path == "/v1/drives/default/shares/shr_2":
            self._send_json(200, {"revoked": True, "id": "shr_2"})
            return

        self._send_json(404, {"error": "not_found", "message": f"not found: {path}"})


class TestOpenDriveSDK(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = http.server.HTTPServer(("127.0.0.1", 0), _MockHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self) -> None:
        _MockHandler.recorded.clear()

    def _base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def test_sync_glob_read_and_errors(self) -> None:
        with OpenDrive(base_url=self._base_url(), api_key="od_key_test") as client:
            page = client.files.glob("policies/**/*.md")
            self.assertEqual(len(page.files), 1)
            self.assertEqual(page.files[0].path, "policies/security.md")

            text = client.files.read(page.files[0].document_id, start_line=1, line_count=40)
            self.assertIn("Always use tokens", text.text)

            with self.assertRaises(ProtectedFileError):
                client.files.write("CLAUDE.md", "overwrite attempt")

            with self.assertRaises(StaleVersionError) as ctx:
                client.files.write("notes.md", "hi", expected_revision=1)
            self.assertEqual(ctx.exception.current_revision, 2)
            self.assertEqual(ctx.exception.conflict_path, "notes.conflict-r2-abc.md")

    def test_sync_files_speed_and_agent_endpoints(self) -> None:
        with OpenDrive(base_url=self._base_url(), api_key="od_key_test") as client:
            sem = client.files.semantic_search("token policy", folder_prefix="policies", limit=5)
            self.assertEqual(sem.mode, "hybrid-bm25")
            self.assertEqual(len(sem.results), 1)
            self.assertEqual(sem.results[0].path, "policies/security.md")
            self.assertEqual(sem["query"], "token policy")

            md = client.files.read_markdown("doc_1")
            self.assertEqual(md.extractor, "native-markdown")
            self.assertIn("Always use tokens", md.markdown)

            out = client.files.outline("doc_1")
            self.assertEqual(out.outline.kind, "python")
            self.assertEqual(out.outline.symbols[0].name, "verify_token")
            self.assertEqual(out.outline.total_lines, 88)

            batch = client.files.read_batch(
                [{"document_id": "doc_1", "start_line": 1, "line_count": 20}],
                max_tokens=1000,
            )
            self.assertEqual(len(batch.results), 1)
            self.assertFalse(batch.budget_truncated)

            cs = client.files.apply_changeset(
                [
                    {"action": "write", "path": "a.py", "content": "x = 1\n"},
                    {"action": "edit", "path": "b.py", "old_text": "old", "new_text": "new"},
                ],
                summary="batch update",
            )
            self.assertEqual(cs.applied, 2)
            self.assertEqual(cs.summary, "batch update")

            diff_res = client.files.diff("doc_1", 1, 2)
            self.assertEqual(diff_res.from_revision, 1)
            self.assertEqual(diff_res.to_revision, 2)
            self.assertIn("Use keys.", diff_res.from_text)
            self.assertIn("Always use tokens.", diff_res.to_text)

            reverted = client.files.revert("doc_1", 1, summary="rollback")
            self.assertEqual(reverted.file.revision, 3)

            orient = client.files.orient(query="auth", symbols=["verify_token"], limit=10)
            self.assertEqual(orient.hot_files[0]["path"], "src/auth.py")
            self.assertEqual(orient.symbol_hits[0]["symbol"], "verify_token")
            self.assertEqual(len(orient.blackboard), 1)

            found = client.files.find_files("ath.py", limit=5)
            self.assertEqual(found.files[0].path, "src/auth.py")
            self.assertGreater(found.files[0].score, 0.9)

            mg = client.files.multi_grep(
                ["verify_token", "TokenStore"],
                path_glob="src/**/*.py",
                limit=25,
                max_tokens=2000,
            )
            self.assertEqual(mg.files_searched, 4)
            self.assertEqual(mg.matches[0].matched_query, "verify_token")
            self.assertEqual(mg.matches[0].enclosing_symbol["name"], "verify_token")

    def test_sync_snapshots_leases_blackboard_comments_shares_audit(self) -> None:
        with OpenDrive(base_url=self._base_url(), api_key="od_key_test") as client:
            # Snapshots
            snaps = client.snapshots.list()
            self.assertEqual(len(snaps), 1)
            self.assertEqual(snaps[0].id, "snap_1")

            created_snap = client.snapshots.create("checkpoint-1", description="before refactor")
            self.assertEqual(created_snap.id, "snap_2")
            self.assertEqual(created_snap.name, "checkpoint-1")

            restored = client.snapshots.restore("snap_2")
            self.assertTrue(restored["restored"])
            self.assertEqual(restored["files_restored"], 5)

            deleted_snap = client.snapshots.delete("snap_2")
            self.assertTrue(deleted_snap["deleted"])

            # Leases
            leases = client.leases.list()
            self.assertEqual(leases[0].path, "src/auth.py")

            lease = client.leases.acquire("src/main.py", intent="editing", ttl_seconds=90)
            self.assertEqual(lease.path, "src/main.py")
            self.assertEqual(lease.intent, "editing")

            with self.assertRaises(LeaseHeldError) as lctx:
                client.leases.acquire("locked.txt", intent="write")
            self.assertEqual(lctx.exception.holder["actor"], "other-agent")

            released = client.leases.release("src/main.py", force=True)
            self.assertTrue(released["released"])
            self.assertEqual(released["force"], "true")

            # Blackboard
            bb_list = client.blackboard.list()
            self.assertEqual(bb_list[0].key, "build-status")
            self.assertEqual(bb_list[0].value["tests"], 42)

            bb_set = client.blackboard.set("deploy/state", {"stage": "ready"}, category="deploy")
            self.assertEqual(bb_set.key, "deploy/state")
            self.assertEqual(bb_set.category, "deploy")
            self.assertEqual(bb_set.value["stage"], "ready")

            bb_del = client.blackboard.delete("deploy/state")
            self.assertTrue(bb_del["deleted"])

            # Comments
            threads = client.comments.list(path="src/auth.py")
            self.assertEqual(threads[0].id, "thr_1")
            self.assertEqual(threads[0].messages[0].body, "Check nil token")

            created_thr = client.comments.create(
                "src/auth.py",
                10,
                15,
                "Please guard empty token",
                suggested_diff="- if tok:\n+ if tok and tok.strip():",
            )
            self.assertEqual(created_thr.id, "thr_2")
            self.assertIn("tok.strip()", created_thr.suggested_diff or "")

            replied = client.comments.reply(
                "thr_2",
                "Done in rev 4",
                suggested_diff="+ if tok and tok.strip():",
            )
            self.assertEqual(len(replied.messages), 2)
            self.assertEqual(replied.messages[1].body, "Done in rev 4")

            # Shares
            shares = client.shares.list()
            self.assertEqual(shares[0].id, "shr_1")

            created_share = client.shares.create(
                kind="read",
                document_id="doc_1",
                label="Audit review",
                expires_in_hours=24,
                password="secret",
            )
            self.assertEqual(created_share.share.id, "shr_2")
            self.assertTrue(created_share.share.requires_password)
            self.assertTrue(created_share.token.startswith("od_shr_"))

            revoked = client.shares.revoke("shr_2")
            self.assertTrue(revoked["revoked"])

            # Audit
            events = client.audit.list(actor="agent-1", action="file.write", drive_id="drv_1", limit=25)
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0].actor, "agent-1")
            self.assertEqual(events[0].details["path"], "policies/security.md")

    def test_sync_artifacts_lifecycle(self) -> None:
        with OpenDrive(base_url=self._base_url(), api_key="od_key_test") as client:
            repos = client.artifacts.list_repos()
            self.assertEqual(len(repos), 1)
            self.assertEqual(repos[0].name, "core-app")

            created = client.artifacts.create_repo(
                "agent-sandbox",
                description="Scratch repo",
                drive_id="drv_1",
            )
            self.assertEqual(created.repo.name, "agent-sandbox")
            self.assertEqual(created.token, "art_tok_123")

            forked = client.artifacts.fork(
                "core-app",
                fork_name="core-app-fork-1",
                title="Add OAuth",
                drive_id="drv_1",
                ttl_seconds=1800,
            )
            self.assertEqual(forked.fork.name, "core-app-fork-1")
            self.assertIsNotNone(forked.proposal)
            self.assertEqual(forked.proposal.id, "prop_2")

            synced = client.artifacts.sync_drive("core-app", drive_id="drv_1", message="Sync from drive")
            self.assertTrue(synced["synced"])
            self.assertEqual(synced["commit_hash"], "abc123def")

            committed = client.artifacts.commit(
                "core-app",
                "Add oauth helper",
                [{"path": "src/oauth.py", "content": "def login(): pass\n"}],
            )
            self.assertTrue(committed["committed"])
            self.assertEqual(committed["files_count"], 1)

            proposals = client.artifacts.list_proposals(status="open")
            self.assertEqual(len(proposals), 1)
            self.assertEqual(proposals[0].status, "open")

            checked = client.artifacts.run_sandbox_check("prop_2")
            self.assertEqual(checked.sandbox_status, "passed")
            self.assertIn("clean", checked.sandbox_output)

            merged = client.artifacts.merge_proposal("prop_2")
            self.assertEqual(merged.proposal.status, "merged")
            self.assertEqual(merged.synced_files, ["src/oauth.py"])

    def test_async_client_full_parity(self) -> None:
        async def _run() -> None:
            async with AsyncOpenDrive(base_url=self._base_url(), api_key="od_key_test") as client:
                page = await client.files.glob("policies/**/*.md")
                self.assertEqual(page.files[0].revision, 2)

                sem = await client.files.semantic_search("tokens", folder_prefix="policies", limit=8)
                self.assertEqual(sem.results[0].document_id, "doc_1")

                md = await client.files.read_markdown("doc_1")
                self.assertIn("Always use tokens", md.markdown)

                out = await client.files.outline("doc_1")
                self.assertEqual(out.outline.symbols[1].name, "TokenStore")

                batch = await client.files.read_batch([{"document_id": "doc_1"}], max_tokens=500)
                self.assertEqual(len(batch.results), 1)

                cs = await client.files.apply_changeset(
                    [{"action": "write", "path": "async.py", "content": "ok = True\n"}],
                    summary="async changeset",
                )
                self.assertEqual(cs.applied, 1)

                diff_res = await client.files.diff("doc_1", 1, 2)
                self.assertEqual(diff_res.to_revision, 2)

                reverted = await client.files.revert("doc_1", 1)
                self.assertEqual(reverted.file.revision, 3)

                orient = await client.files.orient(query="auth", symbols=["verify_token"], limit=15)
                self.assertEqual(orient.hot_files[0]["path"], "src/auth.py")

                found = await client.files.find_files("auth", limit=10)
                self.assertEqual(found.files[0].path, "src/auth.py")

                mg = await client.files.multi_grep(["verify_token"], path_glob="src/*.py", limit=10, max_tokens=500)
                self.assertEqual(len(mg.matches), 1)

                # Snapshots
                snaps = await client.snapshots.list()
                self.assertEqual(len(snaps), 1)
                snap = await client.snapshots.create("async-snap", description="desc")
                self.assertEqual(snap.id, "snap_2")
                self.assertTrue((await client.snapshots.restore("snap_2"))["restored"])
                self.assertTrue((await client.snapshots.delete("snap_2"))["deleted"])

                # Leases
                self.assertEqual(len(await client.leases.list()), 1)
                lease = await client.leases.acquire("src/async.py", intent="async edit", ttl_seconds=60)
                self.assertEqual(lease.path, "src/async.py")
                self.assertTrue((await client.leases.release("src/async.py"))["released"])

                # Artifacts
                repos = await client.artifacts.list_repos()
                self.assertEqual(repos[0].name, "core-app")
                created_repo = await client.artifacts.create_repo("async-repo", description="d", drive_id="drv_1")
                self.assertEqual(created_repo.repo.name, "async-repo")
                forked = await client.artifacts.fork("core-app", fork_name="core-app-fork-1", title="Async PR")
                self.assertEqual(forked.proposal.id, "prop_2")
                self.assertTrue((await client.artifacts.sync_drive("core-app", message="sync"))["synced"])
                self.assertTrue(
                    (await client.artifacts.commit("core-app", "msg", [{"path": "a.txt", "content": "hi"}]))[
                        "committed"
                    ]
                )
                self.assertEqual(len(await client.artifacts.list_proposals(status="open")), 1)
                checked = await client.artifacts.run_sandbox_check("prop_2")
                self.assertEqual(checked.sandbox_status, "passed")
                merged = await client.artifacts.merge_proposal("prop_2")
                self.assertEqual(merged.proposal.status, "merged")

                # Blackboard
                self.assertEqual(len(await client.blackboard.list()), 1)
                entry = await client.blackboard.set("task/1", {"done": True}, category="plan")
                self.assertEqual(entry.key, "task/1")
                self.assertTrue((await client.blackboard.delete("task/1"))["deleted"])

                # Comments
                self.assertEqual(len(await client.comments.list(path="src/auth.py")), 1)
                thr = await client.comments.create("src/auth.py", 1, 2, "Async review")
                self.assertEqual(thr.id, "thr_2")
                rep = await client.comments.reply("thr_2", "Async reply")
                self.assertEqual(len(rep.messages), 2)

                # Shares & Audit
                self.assertEqual(len(await client.shares.list()), 1)
                shr = await client.shares.create(kind="read", document_id="doc_1", label="Async")
                self.assertEqual(shr.share.id, "shr_2")
                self.assertTrue((await client.shares.revoke("shr_2"))["revoked"])

                aud = await client.audit.list(actor="agent-1", limit=10)
                self.assertEqual(aud[0].id, "aud_1")

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()
