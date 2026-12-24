from __future__ import annotations

import asyncio
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

from .errors import (
    LeaseHeldError,
    OpenDriveError,
    ProtectedFileError,
    ScopeDeniedError,
    StaleVersionError,
)
from .models import (
    ArtifactCreateResult,
    ArtifactForkResult,
    ArtifactMergeResult,
    ArtifactProposal,
    ArtifactRepo,
    AuditEvent,
    BlackboardEntry,
    ChangesetResult,
    CommentThread,
    DiffResult,
    Drive,
    FileEntry,
    FileOutlineResult,
    FilePage,
    FindFilesResult,
    GrepResult,
    Lease,
    MarkdownResult,
    MultiGrepResult,
    OrientResult,
    ReadBatchResult,
    ReadResult,
    RevisionEntry,
    SandboxToken,
    SemanticSearchResult,
    ShareCreateResult,
    ShareLink,
    Snapshot,
    WriteResult,
)


def _raise_api_error(status: int, raw_body: bytes) -> None:
    try:
        payload = json.loads(raw_body.decode("utf-8"))
    except Exception:
        payload = {"message": raw_body.decode("utf-8", errors="replace")}
    code = str(payload.get("error", "api_error"))
    msg = str(payload.get("message", f"HTTP {status}"))

    if status == 409 and code == "stale_version":
        raise StaleVersionError(msg, status=status, code=code, payload=payload)
    if status == 409 and code == "lease_held":
        raise LeaseHeldError(msg, status=status, code=code, payload=payload)
    if status == 403 and code == "protected_file":
        raise ProtectedFileError(msg, status=status, code=code, payload=payload)
    if status == 403 and code == "scope_denied":
        raise ScopeDeniedError(msg, status=status, code=code, payload=payload)
    raise OpenDriveError(msg, status=status, code=code, payload=payload)


class _Transport:
    def __init__(
        self,
        base_url: str,
        api_key: str,
        timeout: float = 30.0,
        cf_access_client_id: Optional[str] = None,
        cf_access_client_secret: Optional[str] = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.timeout = timeout
        self.cf_access_client_id = cf_access_client_id or os.getenv("CF_ACCESS_CLIENT_ID")
        self.cf_access_client_secret = cf_access_client_secret or os.getenv("CF_ACCESS_CLIENT_SECRET")
        parsed = urllib.parse.urlparse(self.base_url)
        if parsed.hostname in ("127.0.0.1", "localhost", "::1"):
            self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        else:
            self._opener = urllib.request.build_opener()

    def _auth_headers(self) -> Dict[str, str]:
        h: Dict[str, str] = {}
        if self.api_key:
            h["Authorization"] = f"Bearer {self.api_key}"
        if self.cf_access_client_id and self.cf_access_client_secret:
            h["CF-Access-Client-Id"] = self.cf_access_client_id
            h["CF-Access-Client-Secret"] = self.cf_access_client_secret
        return h

    def request_json(
        self,
        method: str,
        path: str,
        *,
        params: Optional[Dict[str, Any]] = None,
        json_body: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        url = f"{self.base_url}{path}"
        if params:
            cleaned = {k: str(v) for k, v in params.items() if v is not None}
            if cleaned:
                url = f"{url}?{urllib.parse.urlencode(cleaned)}"

        headers = self._auth_headers()

        data: Optional[bytes] = None
        if json_body is not None:
            data = json.dumps(json_body).encode("utf-8")
            headers["Content-Type"] = "application/json"

        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                raw = resp.read()
                return json.loads(raw.decode("utf-8")) if raw else {}
        except urllib.error.HTTPError as e:
            _raise_api_error(e.code, e.read())
            raise  # unreachable

    def request_bytes(
        self,
        method: str,
        path: str,
        *,
        params: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
        data: Optional[bytes] = None,
    ) -> bytes:
        url = f"{self.base_url}{path}"
        if params:
            cleaned = {k: str(v) for k, v in params.items() if v is not None}
            if cleaned:
                url = f"{url}?{urllib.parse.urlencode(cleaned)}"

        req_headers = self._auth_headers()
        if headers:
            req_headers.update(headers)

        req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            _raise_api_error(e.code, e.read())
            raise


class FilesResource:
    def __init__(self, transport: _Transport, default_drive: str) -> None:
        self._t = transport
        self._default_drive = default_drive

    def _drv(self, drive_id: Optional[str]) -> str:
        return urllib.parse.quote(drive_id or self._default_drive, safe="")

    def list(
        self,
        *,
        folder_id: Optional[str] = None,
        prefix: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        include_deleted: bool = False,
        drive_id: Optional[str] = None,
    ) -> FilePage:
        data = self._t.request_json(
            "GET",
            f"/v1/drives/{self._drv(drive_id)}/files",
            params={
                "folder_id": folder_id,
                "prefix": prefix,
                "limit": limit,
                "cursor": cursor,
                "include_deleted": "true" if include_deleted else None,
            },
        )
        return FilePage.from_dict(data)

    def glob(
        self,
        pattern: str,
        *,
        folder_id: Optional[str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        drive_id: Optional[str] = None,
    ) -> FilePage:
        data = self._t.request_json(
            "GET",
            f"/v1/drives/{self._drv(drive_id)}/files/glob",
            params={
                "pattern": pattern,
                "folder_id": folder_id,
                "limit": limit,
                "cursor": cursor,
            },
        )
        return FilePage.from_dict(data)

    def grep(
        self,
        pattern: str,
        *,
        glob: Optional[str] = None,
        regex: bool = True,
        case_sensitive: bool = False,
        limit: Optional[int] = None,
        drive_id: Optional[str] = None,
    ) -> GrepResult:
        body: Dict[str, Any] = {
            "pattern": pattern,
            "regex": regex,
            "case_sensitive": case_sensitive,
        }
        if glob is not None:
            body["glob"] = glob
        if limit is not None:
            body["limit"] = limit
        data = self._t.request_json(
            "POST", f"/v1/drives/{self._drv(drive_id)}/files/grep", json_body=body
        )
        return GrepResult.from_dict(data)

    def read(
        self,
        document_id: str,
        *,
        start_line: int = 1,
        line_count: Optional[int] = None,
        revision: Optional[int] = None,
        drive_id: Optional[str] = None,
    ) -> ReadResult:
        doc = urllib.parse.quote(document_id, safe="")
        data = self._t.request_json(
            "GET",
            f"/v1/drives/{self._drv(drive_id)}/files/{doc}/content",
            params={
                "start_line": start_line,
                "line_count": line_count,
                "revision": revision,
            },
        )
        return ReadResult.from_dict(data)

    def read_bytes(
        self,
        document_id: str,
        *,
        offset: Optional[int] = None,
        length: Optional[int] = None,
        revision: Optional[int] = None,
        drive_id: Optional[str] = None,
    ) -> bytes:
        doc = urllib.parse.quote(document_id, safe="")
        headers: Dict[str, str] = {}
        params: Dict[str, Any] = {"raw": "1", "revision": revision}
        if offset is not None and length is not None and length > 0:
            headers["Range"] = f"bytes={offset}-{offset + length - 1}"
        elif offset is not None:
            params["offset"] = offset
            if length is not None:
                params["length"] = length
        return self._t.request_bytes(
            "GET",
            f"/v1/drives/{self._drv(drive_id)}/files/{doc}/content",
            params=params,
            headers=headers,
        )

    def write(
        self,
        path: str,
        content: str,
        *,
        expected_revision: Optional[int] = None,
        summary: Optional[str] = None,
        merge: bool = True,
        drive_id: Optional[str] = None,
    ) -> WriteResult:
        body: Dict[str, Any] = {"path": path, "content": content, "merge": merge}
        if expected_revision is not None:
            body["expected_revision"] = expected_revision
        if summary is not None:
            body["summary"] = summary
        data = self._t.request_json(
            "POST", f"/v1/drives/{self._drv(drive_id)}/files", json_body=body
        )
        return WriteResult.from_dict(data)

    def edit(
        self,
        document_id: str,
        *,
        old_text: Optional[str] = None,
        new_text: str,
        replace_all: bool = False,
        start_line: Optional[int] = None,
        end_line: Optional[int] = None,
        expected_revision: Optional[int] = None,
        summary: Optional[str] = None,
        merge: bool = True,
        drive_id: Optional[str] = None,
    ) -> WriteResult:
        doc = urllib.parse.quote(document_id, safe="")
        body: Dict[str, Any] = {
            "new_text": new_text,
            "replace_all": replace_all,
            "merge": merge,
        }
        if old_text is not None:
            body["old_text"] = old_text
        if start_line is not None:
            body["start_line"] = start_line
        if end_line is not None:
            body["end_line"] = end_line
        if expected_revision is not None:
            body["expected_revision"] = expected_revision
        if summary is not None:
            body["summary"] = summary
        data = self._t.request_json(
            "POST", f"/v1/drives/{self._drv(drive_id)}/files/{doc}/edit", json_body=body
        )
        return WriteResult.from_dict(data)

    def delete(self, document_id: str, *, drive_id: Optional[str] = None) -> Dict[str, Any]:
        doc = urllib.parse.quote(document_id, safe="")
        return self._t.request_json("DELETE", f"/v1/drives/{self._drv(drive_id)}/files/{doc}")

    def restore(self, document_id: str, *, drive_id: Optional[str] = None) -> FileEntry:
        doc = urllib.parse.quote(document_id, safe="")
        data = self._t.request_json(
            "POST", f"/v1/drives/{self._drv(drive_id)}/files/{doc}/restore"
        )
        return FileEntry.from_dict(data["file"])

    def revisions(self, document_id: str, *, drive_id: Optional[str] = None) -> List[RevisionEntry]:
        doc = urllib.parse.quote(document_id, safe="")
        data = self._t.request_json(
            "GET", f"/v1/drives/{self._drv(drive_id)}/files/{doc}/revisions"
        )
        return [RevisionEntry.from_dict(r) for r in data.get("revisions", [])]

    def semantic_search(
        self,
        query: str,
        drive_id: Optional[str] = None,
        folder_prefix: Optional[str] = None,
        limit: int = 12,
    ) -> SemanticSearchResult:
        body: Dict[str, Any] = {"query": query, "limit": limit}
        if folder_prefix is not None:
            body["folder_prefix"] = folder_prefix
        data = self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/files/semantic-search",
            json_body=body,
        )
        return SemanticSearchResult.from_dict(data)

    def read_markdown(
        self,
        document_id: str,
        drive_id: Optional[str] = None,
        *,
        revision: Optional[int] = None,
        max_tokens: Optional[int] = None,
    ) -> MarkdownResult:
        doc = urllib.parse.quote(document_id, safe="")
        data = self._t.request_json(
            "GET",
            f"/v1/drives/{self._drv(drive_id)}/files/{doc}/content",
            params={
                "view": "markdown",
                "revision": revision,
                "max_tokens": max_tokens,
            },
        )
        return MarkdownResult.from_dict(data)

    def outline(
        self,
        document_id: str,
        drive_id: Optional[str] = None,
    ) -> FileOutlineResult:
        doc = urllib.parse.quote(document_id, safe="")
        data = self._t.request_json(
            "GET",
            f"/v1/drives/{self._drv(drive_id)}/files/{doc}/outline",
        )
        return FileOutlineResult.from_dict(data)

    def read_batch(
        self,
        items: List[Dict[str, Any]],
        drive_id: Optional[str] = None,
        max_tokens: Optional[int] = None,
    ) -> ReadBatchResult:
        body: Dict[str, Any] = {"items": items}
        if max_tokens is not None:
            body["max_tokens"] = max_tokens
        data = self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/files/read-batch",
            json_body=body,
        )
        return ReadBatchResult.from_dict(data)

    def apply_changeset(
        self,
        operations: List[Dict[str, Any]],
        summary: str = "changeset",
        drive_id: Optional[str] = None,
    ) -> ChangesetResult:
        body: Dict[str, Any] = {
            "summary": summary,
            "operations": operations,
        }
        data = self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/files/changeset",
            json_body=body,
        )
        return ChangesetResult.from_dict(data)

    def diff(
        self,
        document_id: str,
        from_revision: Optional[int] = None,
        to_revision: Optional[int] = None,
        drive_id: Optional[str] = None,
    ) -> DiffResult:
        doc = urllib.parse.quote(document_id, safe="")
        data = self._t.request_json(
            "GET",
            f"/v1/drives/{self._drv(drive_id)}/files/{doc}/diff",
            params={"from": from_revision, "to": to_revision},
        )
        return DiffResult.from_dict(data)

    def revert(
        self,
        document_id: str,
        revision: int,
        summary: Optional[str] = None,
        drive_id: Optional[str] = None,
    ) -> WriteResult:
        doc = urllib.parse.quote(document_id, safe="")
        body: Dict[str, Any] = {"revision": revision}
        if summary is not None:
            body["summary"] = summary
        data = self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/files/{doc}/revert",
            json_body=body,
        )
        return WriteResult.from_dict(data)

    def orient(
        self,
        query: Optional[str] = None,
        symbols: Optional[List[str]] = None,
        limit: int = 15,
        drive_id: Optional[str] = None,
    ) -> OrientResult:
        body: Dict[str, Any] = {"limit": limit}
        if query is not None:
            body["query"] = query
        if symbols is not None:
            body["symbols"] = symbols
        data = self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/orient",
            json_body=body,
        )
        return OrientResult.from_dict(data)

    def find_files(
        self,
        query: str,
        limit: int = 20,
        drive_id: Optional[str] = None,
    ) -> FindFilesResult:
        data = self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/find-files",
            json_body={"query": query, "limit": limit},
        )
        return FindFilesResult.from_dict(data)

    def multi_grep(
        self,
        queries: List[str],
        path_glob: Optional[str] = None,
        limit: int = 50,
        max_tokens: Optional[int] = None,
        drive_id: Optional[str] = None,
        *,
        case_sensitive: Optional[bool] = None,
        context_lines: Optional[int] = None,
    ) -> MultiGrepResult:
        body: Dict[str, Any] = {"queries": queries, "limit": limit}
        if path_glob is not None:
            body["path_glob"] = path_glob
        if max_tokens is not None:
            body["max_tokens"] = max_tokens
        if case_sensitive is not None:
            body["case_sensitive"] = case_sensitive
        if context_lines is not None:
            body["context_lines"] = context_lines
        data = self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/multi-grep",
            json_body=body,
        )
        return MultiGrepResult.from_dict(data)


class DrivesResource:
    def __init__(self, transport: _Transport) -> None:
        self._t = transport

    def list(self) -> List[Drive]:
        data = self._t.request_json("GET", "/v1/drives")
        return [Drive.from_dict(d) for d in data.get("drives", [])]

    def create(self, name: str, description: str = "") -> Drive:
        data = self._t.request_json(
            "POST", "/v1/drives", json_body={"name": name, "description": description}
        )
        return Drive.from_dict(data["drive"])


class SandboxTokensResource:
    def __init__(self, transport: _Transport, default_drive: str) -> None:
        self._t = transport
        self._default_drive = default_drive

    def create(
        self,
        *,
        drive_id: Optional[str] = None,
        folder_prefix: str = "",
        name: str = "sandbox",
        access: str = "read",
        ttl_seconds: int = 3600,
    ) -> SandboxToken:
        data = self._t.request_json(
            "POST",
            "/v1/sandbox-tokens",
            json_body={
                "drive_id": drive_id or self._default_drive,
                "folder_prefix": folder_prefix,
                "name": name,
                "access": access,
                "ttl_seconds": ttl_seconds,
            },
        )
        return SandboxToken.from_dict(data["sandbox_token"])

    def list(self) -> List[SandboxToken]:
        data = self._t.request_json("GET", "/v1/sandbox-tokens")
        return [SandboxToken.from_dict(t) for t in data.get("sandbox_tokens", [])]

    def revoke(self, token_id: str) -> bool:
        tid = urllib.parse.quote(token_id, safe="")
        data = self._t.request_json("DELETE", f"/v1/sandbox-tokens/{tid}")
        return bool(data.get("revoked", False))


class SnapshotsResource:
    def __init__(self, transport: _Transport, default_drive: str) -> None:
        self._t = transport
        self._default_drive = default_drive

    def _drv(self, drive_id: Optional[str]) -> str:
        return urllib.parse.quote(drive_id or self._default_drive, safe="")

    def list(self, drive_id: Optional[str] = None) -> List[Snapshot]:
        data = self._t.request_json(
            "GET", f"/v1/drives/{self._drv(drive_id)}/snapshots"
        )
        return [Snapshot.from_dict(s) for s in data.get("snapshots", [])]

    def create(
        self,
        name: str,
        description: str = "",
        drive_id: Optional[str] = None,
    ) -> Snapshot:
        data = self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/snapshots",
            json_body={"name": name, "description": description},
        )
        return Snapshot.from_dict(data["snapshot"])

    def restore(
        self,
        snapshot_id: str,
        drive_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        sid = urllib.parse.quote(snapshot_id, safe="")
        return self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/snapshots/{sid}/restore",
        )

    def delete(
        self,
        snapshot_id: str,
        drive_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        sid = urllib.parse.quote(snapshot_id, safe="")
        return self._t.request_json(
            "DELETE",
            f"/v1/drives/{self._drv(drive_id)}/snapshots/{sid}",
        )


class LeasesResource:
    def __init__(self, transport: _Transport, default_drive: str) -> None:
        self._t = transport
        self._default_drive = default_drive

    def _drv(self, drive_id: Optional[str]) -> str:
        return urllib.parse.quote(drive_id or self._default_drive, safe="")

    def list(self, drive_id: Optional[str] = None) -> List[Lease]:
        data = self._t.request_json(
            "GET", f"/v1/drives/{self._drv(drive_id)}/leases"
        )
        return [Lease.from_dict(item) for item in data.get("leases", [])]

    def acquire(
        self,
        path: str,
        intent: str = "",
        ttl_seconds: int = 120,
        drive_id: Optional[str] = None,
    ) -> Lease:
        data = self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/leases",
            json_body={"path": path, "intent": intent, "ttl_seconds": ttl_seconds},
        )
        return Lease.from_dict(data["lease"])

    def release(
        self,
        path: str,
        force: bool = False,
        drive_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return self._t.request_json(
            "DELETE",
            f"/v1/drives/{self._drv(drive_id)}/leases",
            params={"path": path, "force": "true" if force else None},
        )


class ArtifactsResource:
    def __init__(self, transport: _Transport, default_drive: str) -> None:
        self._t = transport
        self._default_drive = default_drive

    def list_repos(self, cursor: Optional[str] = None) -> List[ArtifactRepo]:
        data = self._t.request_json(
            "GET",
            "/v1/artifacts/repos",
            params={"cursor": cursor},
        )
        return [ArtifactRepo.from_dict(r) for r in data.get("repos", [])]

    def create_repo(
        self,
        name: str,
        description: str = "",
        drive_id: Optional[str] = None,
    ) -> ArtifactCreateResult:
        body: Dict[str, Any] = {"name": name, "description": description}
        if drive_id is not None:
            body["drive_id"] = drive_id
        data = self._t.request_json("POST", "/v1/artifacts/repos", json_body=body)
        return ArtifactCreateResult.from_dict(data)

    def fork(
        self,
        repo_name: str,
        fork_name: Optional[str] = None,
        title: Optional[str] = None,
        drive_id: Optional[str] = None,
        ttl_seconds: int = 3600,
    ) -> ArtifactForkResult:
        repo = urllib.parse.quote(repo_name, safe="")
        body: Dict[str, Any] = {"ttl_seconds": ttl_seconds}
        if fork_name is not None:
            body["fork_name"] = fork_name
        if title is not None:
            body["title"] = title
        if drive_id is not None:
            body["drive_id"] = drive_id
        data = self._t.request_json(
            "POST", f"/v1/artifacts/repos/{repo}/fork", json_body=body
        )
        return ArtifactForkResult.from_dict(data)

    def sync_drive(
        self,
        repo_name: str,
        drive_id: Optional[str] = None,
        message: Optional[str] = None,
    ) -> Dict[str, Any]:
        repo = urllib.parse.quote(repo_name, safe="")
        body: Dict[str, Any] = {"drive_id": drive_id or self._default_drive}
        if message is not None:
            body["message"] = message
        return self._t.request_json(
            "POST", f"/v1/artifacts/repos/{repo}/sync-drive", json_body=body
        )

    def commit(
        self,
        repo_name: str,
        message: str,
        files: List[Dict[str, Any]],
    ) -> Dict[str, Any]:
        repo = urllib.parse.quote(repo_name, safe="")
        return self._t.request_json(
            "POST",
            f"/v1/artifacts/repos/{repo}/commit",
            json_body={"message": message, "files": files},
        )

    def list_proposals(self, status: Optional[str] = None) -> List[ArtifactProposal]:
        data = self._t.request_json(
            "GET",
            "/v1/artifacts/proposals",
            params={"status": status},
        )
        return [ArtifactProposal.from_dict(p) for p in data.get("proposals", [])]

    def run_sandbox_check(self, proposal_id: str) -> ArtifactProposal:
        pid = urllib.parse.quote(proposal_id, safe="")
        data = self._t.request_json(
            "POST", f"/v1/artifacts/proposals/{pid}/sandbox-check"
        )
        proposal = data.get("proposal")
        return ArtifactProposal.from_dict(proposal if isinstance(proposal, dict) else data)

    def merge_proposal(
        self,
        proposal_id: str,
        *,
        revoke_tokens: Optional[bool] = None,
    ) -> ArtifactMergeResult:
        pid = urllib.parse.quote(proposal_id, safe="")
        body: Optional[Dict[str, Any]] = None
        if revoke_tokens is not None:
            body = {"revoke_tokens": revoke_tokens}
        data = self._t.request_json(
            "POST",
            f"/v1/artifacts/proposals/{pid}/merge",
            json_body=body,
        )
        return ArtifactMergeResult.from_dict(data)


class BlackboardResource:
    def __init__(self, transport: _Transport, default_drive: str) -> None:
        self._t = transport
        self._default_drive = default_drive

    def _drv(self, drive_id: Optional[str]) -> str:
        return urllib.parse.quote(drive_id or self._default_drive, safe="")

    def list(self, drive_id: Optional[str] = None) -> List[BlackboardEntry]:
        data = self._t.request_json(
            "GET", f"/v1/drives/{self._drv(drive_id)}/blackboard"
        )
        return [BlackboardEntry.from_dict(e) for e in data.get("entries", [])]

    def set(
        self,
        key: str,
        value: Any,
        category: str = "note",
        drive_id: Optional[str] = None,
    ) -> BlackboardEntry:
        encoded_key = urllib.parse.quote(key, safe="")
        data = self._t.request_json(
            "PUT",
            f"/v1/drives/{self._drv(drive_id)}/blackboard/{encoded_key}",
            json_body={"value": value, "category": category},
        )
        return BlackboardEntry.from_dict(data["entry"])

    def delete(
        self,
        key: str,
        drive_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        encoded_key = urllib.parse.quote(key, safe="")
        return self._t.request_json(
            "DELETE",
            f"/v1/drives/{self._drv(drive_id)}/blackboard/{encoded_key}",
        )


class CommentsResource:
    def __init__(self, transport: _Transport, default_drive: str) -> None:
        self._t = transport
        self._default_drive = default_drive

    def _drv(self, drive_id: Optional[str]) -> str:
        return urllib.parse.quote(drive_id or self._default_drive, safe="")

    def list(
        self,
        path: Optional[str] = None,
        drive_id: Optional[str] = None,
    ) -> List[CommentThread]:
        data = self._t.request_json(
            "GET",
            f"/v1/drives/{self._drv(drive_id)}/comments",
            params={"path": path},
        )
        return [CommentThread.from_dict(t) for t in data.get("threads", [])]

    def create(
        self,
        path: str,
        start_line: int,
        end_line: int,
        body: str,
        suggested_diff: Optional[str] = None,
        drive_id: Optional[str] = None,
    ) -> CommentThread:
        payload: Dict[str, Any] = {
            "path": path,
            "start_line": start_line,
            "end_line": end_line,
            "body": body,
        }
        if suggested_diff is not None:
            payload["suggested_diff"] = suggested_diff
        data = self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/comments",
            json_body=payload,
        )
        return CommentThread.from_dict(data["thread"])

    def reply(
        self,
        thread_id: str,
        body: str,
        suggested_diff: Optional[str] = None,
        drive_id: Optional[str] = None,
    ) -> CommentThread:
        tid = urllib.parse.quote(thread_id, safe="")
        payload: Dict[str, Any] = {"body": body}
        if suggested_diff is not None:
            payload["suggested_diff"] = suggested_diff
        data = self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/comments/{tid}/reply",
            json_body=payload,
        )
        return CommentThread.from_dict(data["thread"])


class SharesResource:
    def __init__(self, transport: _Transport, default_drive: str) -> None:
        self._t = transport
        self._default_drive = default_drive

    def _drv(self, drive_id: Optional[str]) -> str:
        return urllib.parse.quote(drive_id or self._default_drive, safe="")

    def list(self, drive_id: Optional[str] = None) -> List[ShareLink]:
        data = self._t.request_json(
            "GET", f"/v1/drives/{self._drv(drive_id)}/shares"
        )
        return [ShareLink.from_dict(s) for s in data.get("shares", [])]

    def create(
        self,
        kind: str = "read",
        document_id: Optional[str] = None,
        folder_prefix: str = "",
        label: str = "",
        expires_in_hours: int = 168,
        password: Optional[str] = None,
        drive_id: Optional[str] = None,
    ) -> ShareCreateResult:
        payload: Dict[str, Any] = {
            "kind": kind,
            "folder_prefix": folder_prefix,
            "label": label,
            "expires_in_hours": expires_in_hours,
        }
        if document_id is not None:
            payload["document_id"] = document_id
        if password is not None:
            payload["password"] = password
        data = self._t.request_json(
            "POST",
            f"/v1/drives/{self._drv(drive_id)}/shares",
            json_body=payload,
        )
        return ShareCreateResult.from_dict(data)

    def revoke(
        self,
        share_id: str,
        drive_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        sid = urllib.parse.quote(share_id, safe="")
        return self._t.request_json(
            "DELETE",
            f"/v1/drives/{self._drv(drive_id)}/shares/{sid}",
        )


class AuditResource:
    def __init__(self, transport: _Transport) -> None:
        self._t = transport

    def list(
        self,
        actor: Optional[str] = None,
        action: Optional[str] = None,
        drive_id: Optional[str] = None,
        limit: int = 100,
    ) -> List[AuditEvent]:
        data = self._t.request_json(
            "GET",
            "/v1/audit-logs",
            params={
                "actor": actor,
                "action": action,
                "drive_id": drive_id,
                "limit": limit,
            },
        )
        return [AuditEvent.from_dict(e) for e in data.get("events", [])]


class OpenDrive:
    """Synchronous OpenDrive SDK client."""

    def __init__(
        self,
        *,
        base_url: Optional[str] = None,
        api_key: Optional[str] = None,
        default_drive: Optional[str] = None,
        timeout: float = 30.0,
    ) -> None:
        resolved_url = base_url or os.getenv("OPENDRIVE_URL", "http://127.0.0.1:8787")
        resolved_key = (
            api_key
            or os.getenv("OPENDRIVE_API_KEY")
            or os.getenv("FLASHDRIVE_API_KEY")
            or ""
        )
        resolved_drive = default_drive or os.getenv("OPENDRIVE_DRIVE", "default")
        self._transport = _Transport(resolved_url, resolved_key, timeout=timeout)
        self.files = FilesResource(self._transport, resolved_drive)
        self.drives = DrivesResource(self._transport)
        self.sandbox_tokens = SandboxTokensResource(self._transport, resolved_drive)
        self.snapshots = SnapshotsResource(self._transport, resolved_drive)
        self.leases = LeasesResource(self._transport, resolved_drive)
        self.artifacts = ArtifactsResource(self._transport, resolved_drive)
        self.blackboard = BlackboardResource(self._transport, resolved_drive)
        self.comments = CommentsResource(self._transport, resolved_drive)
        self.shares = SharesResource(self._transport, resolved_drive)
        self.audit = AuditResource(self._transport)

    def __enter__(self) -> "OpenDrive":
        return self

    def __exit__(self, *args: Any) -> None:
        pass


class _AsyncResourceProxy:
    def __init__(self, sync_resource: Any) -> None:
        self._sync = sync_resource

    def __getattr__(self, name: str) -> Any:
        attr = getattr(self._sync, name)
        if not callable(attr):
            return attr

        async def _wrapper(*args: Any, **kwargs: Any) -> Any:
            return await asyncio.to_thread(attr, *args, **kwargs)

        return _wrapper


class AsyncOpenDrive:
    """Asynchronous OpenDrive SDK client mirroring OpenDrive's full API."""

    def __init__(
        self,
        *,
        base_url: Optional[str] = None,
        api_key: Optional[str] = None,
        default_drive: Optional[str] = None,
        timeout: float = 30.0,
    ) -> None:
        self._sync = OpenDrive(
            base_url=base_url,
            api_key=api_key,
            default_drive=default_drive,
            timeout=timeout,
        )
        self.files = _AsyncResourceProxy(self._sync.files)
        self.drives = _AsyncResourceProxy(self._sync.drives)
        self.sandbox_tokens = _AsyncResourceProxy(self._sync.sandbox_tokens)
        self.snapshots = _AsyncResourceProxy(self._sync.snapshots)
        self.leases = _AsyncResourceProxy(self._sync.leases)
        self.artifacts = _AsyncResourceProxy(self._sync.artifacts)
        self.blackboard = _AsyncResourceProxy(self._sync.blackboard)
        self.comments = _AsyncResourceProxy(self._sync.comments)
        self.shares = _AsyncResourceProxy(self._sync.shares)
        self.audit = _AsyncResourceProxy(self._sync.audit)

    async def __aenter__(self) -> "AsyncOpenDrive":
        return self

    async def __aexit__(self, *args: Any) -> None:
        pass


# Drop-in compatibility alias for FlashDrive SDK naming
Flashdrive = OpenDrive
AsyncFlashdrive = AsyncOpenDrive
