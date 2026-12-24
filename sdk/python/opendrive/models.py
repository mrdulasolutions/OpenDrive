from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any, Dict, List, Optional


class _ModelMixin:
    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)  # type: ignore[arg-type]

    def __getitem__(self, key: str) -> Any:
        try:
            return getattr(self, key)
        except AttributeError as exc:
            raise KeyError(key) from exc

    def get(self, key: str, default: Any = None) -> Any:
        return getattr(self, key, default)

    def __contains__(self, key: object) -> bool:
        return isinstance(key, str) and hasattr(self, key)


@dataclass
class Drive:
    id: str
    workspace_id: str
    name: str
    slug: str
    description: str = ""
    is_default: bool = False
    created_at: str = ""

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "Drive":
        return cls(
            id=d["id"],
            workspace_id=d.get("workspace_id", ""),
            name=d["name"],
            slug=d["slug"],
            description=d.get("description", ""),
            is_default=bool(d.get("is_default", False)),
            created_at=d.get("created_at", ""),
        )


@dataclass
class FileEntry:
    document_id: str
    drive_id: str
    path: str
    filename: str
    folder_id: str
    format: str
    is_binary: bool
    size_bytes: int
    revision: int
    sha256: str
    external_id: Optional[str] = None
    created_at: str = ""
    updated_at: str = ""
    deleted_at: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "FileEntry":
        return cls(
            document_id=d["document_id"],
            drive_id=d["drive_id"],
            path=d["path"],
            filename=d["filename"],
            folder_id=d["folder_id"],
            format=d["format"],
            is_binary=bool(d.get("is_binary", False)),
            size_bytes=int(d["size_bytes"]),
            revision=int(d["revision"]),
            sha256=d.get("sha256", ""),
            external_id=d.get("external_id"),
            created_at=d.get("created_at", ""),
            updated_at=d.get("updated_at", ""),
            deleted_at=d.get("deleted_at"),
        )


@dataclass
class FilePage:
    drive_id: str
    files: List[FileEntry]
    next_cursor: Optional[str]
    complete: bool

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "FilePage":
        return cls(
            drive_id=d["drive_id"],
            files=[FileEntry.from_dict(x) for x in d.get("files", [])],
            next_cursor=d.get("next_cursor"),
            complete=bool(d.get("complete", True)),
        )


@dataclass
class ReadResult:
    document_id: str
    path: str
    revision: int
    format: str
    size_bytes: int
    text: str
    start_line: int
    end_line: int
    total_lines: int
    truncated: bool

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "ReadResult":
        return cls(
            document_id=d["document_id"],
            path=d["path"],
            revision=int(d["revision"]),
            format=d.get("format", "text/plain"),
            size_bytes=int(d.get("size_bytes", 0)),
            text=d.get("text", ""),
            start_line=int(d.get("start_line", 0)),
            end_line=int(d.get("end_line", 0)),
            total_lines=int(d.get("total_lines", 0)),
            truncated=bool(d.get("truncated", False)),
        )


@dataclass
class WriteResult:
    file: FileEntry
    merged: bool = False
    merged_from_revision: Optional[int] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "WriteResult":
        return cls(
            file=FileEntry.from_dict(d["file"]),
            merged=bool(d.get("merged", False)),
            merged_from_revision=d.get("merged_from_revision"),
        )


@dataclass
class GrepMatch:
    document_id: str
    path: str
    line_number: int
    line: str
    match_start: int = 0
    match_end: int = 0

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "GrepMatch":
        return cls(
            document_id=d["document_id"],
            path=d["path"],
            line_number=int(d["line_number"]),
            line=d["line"],
            match_start=int(d.get("match_start", 0)),
            match_end=int(d.get("match_end", 0)),
        )


@dataclass
class GrepResult:
    drive_id: str
    pattern: str
    files_scanned: int
    matches: List[GrepMatch]
    truncated: bool

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "GrepResult":
        return cls(
            drive_id=d["drive_id"],
            pattern=d["pattern"],
            files_scanned=int(d.get("files_scanned", 0)),
            matches=[GrepMatch.from_dict(m) for m in d.get("matches", [])],
            truncated=bool(d.get("truncated", False)),
        )


@dataclass
class RevisionEntry:
    id: str
    document_id: str
    revision: int
    size_bytes: int
    sha256: str
    actor: str
    summary: str
    merged_from_revision: Optional[int]
    created_at: str

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "RevisionEntry":
        return cls(
            id=d["id"],
            document_id=d["document_id"],
            revision=int(d["revision"]),
            size_bytes=int(d["size_bytes"]),
            sha256=d["sha256"],
            actor=d["actor"],
            summary=d.get("summary", ""),
            merged_from_revision=d.get("merged_from_revision"),
            created_at=d["created_at"],
        )


@dataclass
class SandboxToken:
    id: str
    drive_id: str
    folder_prefix: str
    name: str
    prefix: str
    access: str
    ttl_seconds: int
    expires_at: str
    token: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "SandboxToken":
        return cls(
            id=d["id"],
            drive_id=d["drive_id"],
            folder_prefix=d.get("folder_prefix", ""),
            name=d.get("name", ""),
            prefix=d.get("prefix", ""),
            access=d["access"],
            ttl_seconds=int(d["ttl_seconds"]),
            expires_at=d["expires_at"],
            token=d.get("token"),
        )


@dataclass
class SemanticSearchHit(_ModelMixin):
    document_id: str
    path: str
    chunk_index: int = 0
    start_line: int = 1
    end_line: int = 1
    score: float = 0.0
    snippet: str = ""
    mode: str = ""

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "SemanticSearchHit":
        return cls(
            document_id=str(d.get("document_id", "")),
            path=str(d.get("path", "")),
            chunk_index=int(d.get("chunk_index", 0)),
            start_line=int(d.get("start_line", 1)),
            end_line=int(d.get("end_line", 1)),
            score=float(d.get("score", 0.0)),
            snippet=str(d.get("snippet", "")),
            mode=str(d.get("mode", "")),
        )


@dataclass
class SemanticSearchResult(_ModelMixin):
    drive_id: str
    query: str
    mode: str
    results: List[SemanticSearchHit] = field(default_factory=list)

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "SemanticSearchResult":
        return cls(
            drive_id=str(d.get("drive_id", "")),
            query=str(d.get("query", "")),
            mode=str(d.get("mode", "")),
            results=[SemanticSearchHit.from_dict(x) for x in d.get("results", [])],
        )


@dataclass
class MarkdownResult(_ModelMixin):
    document_id: str
    path: str
    revision: int
    extractor: str
    markdown: str
    truncated: bool = False

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "MarkdownResult":
        return cls(
            document_id=str(d.get("document_id", "")),
            path=str(d.get("path", "")),
            revision=int(d.get("revision", 0)),
            extractor=str(d.get("extractor", "")),
            markdown=str(d.get("markdown", "")),
            truncated=bool(d.get("truncated", False)),
        )


@dataclass
class OutlineSymbol(_ModelMixin):
    name: str
    kind: str
    line: int
    depth: int = 0

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "OutlineSymbol":
        return cls(
            name=str(d.get("name", "")),
            kind=str(d.get("kind", "")),
            line=int(d.get("line", 0)),
            depth=int(d.get("depth", 0)),
        )


@dataclass
class DocumentOutline(_ModelMixin):
    kind: str
    symbols: List[OutlineSymbol] = field(default_factory=list)
    total_lines: int = 0
    schema: Optional[List[str]] = None
    sample_rows: Optional[List[Any]] = None
    row_count: Optional[int] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "DocumentOutline":
        return cls(
            kind=str(d.get("kind", "text")),
            symbols=[OutlineSymbol.from_dict(s) for s in d.get("symbols", [])],
            total_lines=int(d.get("total_lines", 0)),
            schema=d.get("schema"),
            sample_rows=d.get("sample_rows"),
            row_count=int(d["row_count"]) if d.get("row_count") is not None else None,
        )


@dataclass
class FileOutlineResult(_ModelMixin):
    document_id: str
    path: str
    revision: int
    outline: DocumentOutline
    is_binary: bool = False

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "FileOutlineResult":
        return cls(
            document_id=str(d.get("document_id", "")),
            path=str(d.get("path", "")),
            revision=int(d.get("revision", 0)),
            outline=DocumentOutline.from_dict(d.get("outline") or {}),
            is_binary=bool(d.get("is_binary", False)),
        )


@dataclass
class ReadBatchResult(_ModelMixin):
    drive_id: str
    results: List[Dict[str, Any]] = field(default_factory=list)
    budget_truncated: bool = False

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "ReadBatchResult":
        return cls(
            drive_id=str(d.get("drive_id", "")),
            results=list(d.get("results", [])),
            budget_truncated=bool(d.get("budget_truncated", False)),
        )


@dataclass
class ChangesetResult(_ModelMixin):
    drive_id: str
    summary: str
    applied: int
    results: List[Dict[str, Any]] = field(default_factory=list)

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "ChangesetResult":
        results = list(d.get("results", []))
        return cls(
            drive_id=str(d.get("drive_id", "")),
            summary=str(d.get("summary", "")),
            applied=int(d.get("applied", len(results))),
            results=results,
        )


@dataclass
class DiffResult(_ModelMixin):
    document_id: str
    path: str
    from_revision: int
    to_revision: int
    from_text: str
    to_text: str
    is_binary: bool = False

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "DiffResult":
        return cls(
            document_id=str(d.get("document_id", "")),
            path=str(d.get("path", "")),
            from_revision=int(d.get("from_revision", 0)),
            to_revision=int(d.get("to_revision", 0)),
            from_text=str(d.get("from_text", "")),
            to_text=str(d.get("to_text", "")),
            is_binary=bool(d.get("is_binary", False)),
        )


@dataclass
class FuzzyFileMatch(_ModelMixin):
    path: str
    document_id: str
    revision: int = 0
    size_bytes: int = 0
    score: float = 0.0
    frecency: float = 0.0
    is_dirty: bool = False

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "FuzzyFileMatch":
        return cls(
            path=str(d.get("path", "")),
            document_id=str(d.get("document_id", "")),
            revision=int(d.get("revision", 0)),
            size_bytes=int(d.get("size_bytes", 0)),
            score=float(d.get("score", 0.0)),
            frecency=float(d.get("frecency", 0.0)),
            is_dirty=bool(d.get("is_dirty", False)),
        )


@dataclass
class FindFilesResult(_ModelMixin):
    drive_id: str
    query: str
    files: List[FuzzyFileMatch] = field(default_factory=list)

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "FindFilesResult":
        return cls(
            drive_id=str(d.get("drive_id", "")),
            query=str(d.get("query", "")),
            files=[FuzzyFileMatch.from_dict(x) for x in d.get("files", [])],
        )


@dataclass
class MultiGrepMatch(_ModelMixin):
    document_id: str
    path: str
    line_number: int
    line: str
    matched_query: str = ""
    enclosing_symbol: Optional[Dict[str, Any]] = None
    context_before: List[Dict[str, Any]] = field(default_factory=list)
    context_after: List[Dict[str, Any]] = field(default_factory=list)
    frecency: float = 0.0

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "MultiGrepMatch":
        return cls(
            document_id=str(d.get("document_id", "")),
            path=str(d.get("path", "")),
            line_number=int(d.get("line_number", 0)),
            line=str(d.get("line", "")),
            matched_query=str(d.get("matched_query", "")),
            enclosing_symbol=d.get("enclosing_symbol"),
            context_before=list(d.get("context_before", [])),
            context_after=list(d.get("context_after", [])),
            frecency=float(d.get("frecency", 0.0)),
        )


@dataclass
class MultiGrepResult(_ModelMixin):
    drive_id: str
    queries: List[str] = field(default_factory=list)
    files_searched: int = 0
    matches: List[MultiGrepMatch] = field(default_factory=list)
    truncated: bool = False

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "MultiGrepResult":
        return cls(
            drive_id=str(d.get("drive_id", "")),
            queries=[str(q) for q in d.get("queries", [])],
            files_searched=int(d.get("files_searched", 0)),
            matches=[MultiGrepMatch.from_dict(m) for m in d.get("matches", [])],
            truncated=bool(d.get("truncated", False)),
        )


@dataclass
class OrientResult(_ModelMixin):
    drive_id: str
    hot_files: List[Dict[str, Any]] = field(default_factory=list)
    fuzzy_matches: List[Dict[str, Any]] = field(default_factory=list)
    symbol_hits: List[Dict[str, Any]] = field(default_factory=list)
    active_leases: List[Dict[str, Any]] = field(default_factory=list)
    live_presence: List[Dict[str, Any]] = field(default_factory=list)
    blackboard: List[Dict[str, Any]] = field(default_factory=list)
    recent_events: List[Dict[str, Any]] = field(default_factory=list)

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "OrientResult":
        return cls(
            drive_id=str(d.get("drive_id", "")),
            hot_files=list(d.get("hot_files", [])),
            fuzzy_matches=list(d.get("fuzzy_matches", [])),
            symbol_hits=list(d.get("symbol_hits", [])),
            active_leases=list(d.get("active_leases", [])),
            live_presence=list(d.get("live_presence", [])),
            blackboard=list(d.get("blackboard", [])),
            recent_events=list(d.get("recent_events", [])),
        )


@dataclass
class Snapshot(_ModelMixin):
    id: str
    drive_id: str
    name: str
    description: str = ""
    workspace_id: str = ""
    file_count: int = 0
    total_bytes: int = 0
    created_by: str = ""
    created_at: str = ""

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "Snapshot":
        return cls(
            id=str(d["id"]),
            drive_id=str(d.get("drive_id", "")),
            name=str(d.get("name", "")),
            description=str(d.get("description", "")),
            workspace_id=str(d.get("workspace_id", "")),
            file_count=int(d.get("file_count", 0)),
            total_bytes=int(d.get("total_bytes", 0)),
            created_by=str(d.get("created_by", "")),
            created_at=str(d.get("created_at", "")),
        )


@dataclass
class Lease(_ModelMixin):
    path: str
    actor: str
    intent: str = ""
    acquired_at: str = ""
    expires_at: str = ""

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "Lease":
        return cls(
            path=str(d.get("path", "")),
            actor=str(d.get("actor", "")),
            intent=str(d.get("intent", "")),
            acquired_at=str(d.get("acquired_at", "")),
            expires_at=str(d.get("expires_at", "")),
        )


@dataclass
class ArtifactRepo(_ModelMixin):
    name: str
    id: str = ""
    description: Optional[str] = None
    default_branch: str = "main"
    remote: str = ""
    drive_id: Optional[str] = None
    parent_repo_name: Optional[str] = None
    link_description: Optional[str] = None
    created_by: Optional[str] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "ArtifactRepo":
        return cls(
            name=str(d.get("name", "")),
            id=str(d.get("id", "")),
            description=d.get("description"),
            default_branch=str(d.get("defaultBranch") or d.get("default_branch") or "main"),
            remote=str(d.get("remote", "")),
            drive_id=d.get("drive_id"),
            parent_repo_name=d.get("parent_repo_name"),
            link_description=d.get("link_description"),
            created_by=d.get("created_by"),
        )


@dataclass
class ArtifactCreateResult(_ModelMixin):
    repo: ArtifactRepo
    token: Any = None
    git_clone_url: str = ""

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "ArtifactCreateResult":
        return cls(
            repo=ArtifactRepo.from_dict(d.get("repo") or d),
            token=d.get("token"),
            git_clone_url=str(d.get("git_clone_url", "")),
        )


@dataclass
class ArtifactProposal(_ModelMixin):
    id: str
    source_repo: str
    fork_repo: str
    title: str
    status: str = "open"
    workspace_id: str = ""
    drive_id: Optional[str] = None
    description: str = ""
    created_by: str = ""
    sandbox_status: str = "none"
    sandbox_output: str = ""
    comments: List[Dict[str, Any]] = field(default_factory=list)
    created_at: str = ""
    updated_at: str = ""

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "ArtifactProposal":
        return cls(
            id=str(d.get("id", "")),
            source_repo=str(d.get("source_repo", "")),
            fork_repo=str(d.get("fork_repo", "")),
            title=str(d.get("title", "")),
            status=str(d.get("status", "open")),
            workspace_id=str(d.get("workspace_id", "")),
            drive_id=d.get("drive_id"),
            description=str(d.get("description", "")),
            created_by=str(d.get("created_by", "")),
            sandbox_status=str(d.get("sandbox_status", "none")),
            sandbox_output=str(d.get("sandbox_output", "")),
            comments=list(d.get("comments", [])),
            created_at=str(d.get("created_at", "")),
            updated_at=str(d.get("updated_at", "")),
        )


@dataclass
class ArtifactForkResult(_ModelMixin):
    fork: ArtifactRepo
    token: Any = None
    git_clone_url: str = ""
    proposal: Optional[ArtifactProposal] = None

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "ArtifactForkResult":
        proposal_data = d.get("proposal")
        return cls(
            fork=ArtifactRepo.from_dict(d.get("fork") or {}),
            token=d.get("token"),
            git_clone_url=str(d.get("git_clone_url", "")),
            proposal=ArtifactProposal.from_dict(proposal_data) if isinstance(proposal_data, dict) else None,
        )


@dataclass
class ArtifactMergeResult(_ModelMixin):
    proposal: Optional[ArtifactProposal] = None
    synced_files: List[str] = field(default_factory=list)
    revoked_tokens: int = 0

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "ArtifactMergeResult":
        proposal_data = d.get("proposal")
        return cls(
            proposal=ArtifactProposal.from_dict(proposal_data) if isinstance(proposal_data, dict) else None,
            synced_files=[str(x) for x in d.get("synced_files", [])],
            revoked_tokens=int(d.get("revoked_tokens", 0)),
        )


@dataclass
class BlackboardEntry(_ModelMixin):
    key: str
    value: Any
    category: str = "note"
    updated_by: str = ""
    updated_at: str = ""

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "BlackboardEntry":
        return cls(
            key=str(d.get("key", "")),
            value=d.get("value"),
            category=str(d.get("category", "note")),
            updated_by=str(d.get("updated_by", "")),
            updated_at=str(d.get("updated_at", "")),
        )


@dataclass
class CommentMessage(_ModelMixin):
    id: str
    actor: str
    body: str
    mentions: List[str] = field(default_factory=list)
    suggested_diff: Optional[str] = None
    created_at: str = ""

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "CommentMessage":
        return cls(
            id=str(d.get("id", "")),
            actor=str(d.get("actor", "")),
            body=str(d.get("body", "")),
            mentions=[str(m) for m in d.get("mentions", [])],
            suggested_diff=d.get("suggested_diff"),
            created_at=str(d.get("created_at", "")),
        )


@dataclass
class CommentThread(_ModelMixin):
    id: str
    drive_id: str
    path: str
    start_line: int
    end_line: int
    status: str = "open"
    messages: List[CommentMessage] = field(default_factory=list)
    suggested_diff: Optional[str] = None
    created_by: str = ""
    created_at: str = ""
    updated_at: str = ""

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "CommentThread":
        return cls(
            id=str(d.get("id", "")),
            drive_id=str(d.get("drive_id", "")),
            path=str(d.get("path", "")),
            start_line=int(d.get("start_line", 1)),
            end_line=int(d.get("end_line", 1)),
            status=str(d.get("status", "open")),
            messages=[CommentMessage.from_dict(m) for m in d.get("messages", [])],
            suggested_diff=d.get("suggested_diff"),
            created_by=str(d.get("created_by", "")),
            created_at=str(d.get("created_at", "")),
            updated_at=str(d.get("updated_at", "")),
        )


@dataclass
class ShareLink(_ModelMixin):
    id: str
    drive_id: str
    kind: str
    workspace_id: str = ""
    document_id: Optional[str] = None
    folder_prefix: str = ""
    label: str = ""
    token_prefix: str = ""
    requires_password: bool = False
    allowed_email_domain: str = ""
    expires_at: str = ""
    max_uses: Optional[int] = None
    use_count: int = 0
    created_by: str = ""
    revoked_at: Optional[str] = None
    created_at: str = ""

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "ShareLink":
        return cls(
            id=str(d.get("id", "")),
            drive_id=str(d.get("drive_id", "")),
            kind=str(d.get("kind", "read")),
            workspace_id=str(d.get("workspace_id", "")),
            document_id=d.get("document_id"),
            folder_prefix=str(d.get("folder_prefix", "")),
            label=str(d.get("label", "")),
            token_prefix=str(d.get("token_prefix", "")),
            requires_password=bool(d.get("requires_password", False)),
            allowed_email_domain=str(d.get("allowed_email_domain", "")),
            expires_at=str(d.get("expires_at", "")),
            max_uses=int(d["max_uses"]) if d.get("max_uses") is not None else None,
            use_count=int(d.get("use_count", 0)),
            created_by=str(d.get("created_by", "")),
            revoked_at=d.get("revoked_at"),
            created_at=str(d.get("created_at", "")),
        )


@dataclass
class ShareCreateResult(_ModelMixin):
    share: ShareLink
    token: str = ""
    share_url: str = ""

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "ShareCreateResult":
        return cls(
            share=ShareLink.from_dict(d.get("share") or {}),
            token=str(d.get("token", "")),
            share_url=str(d.get("share_url", "")),
        )


@dataclass
class AuditEvent(_ModelMixin):
    id: str
    workspace_id: str
    actor: str
    action: str
    drive_id: Optional[str] = None
    token_type: str = ""
    resource_id: Optional[str] = None
    details: Dict[str, Any] = field(default_factory=dict)
    created_at: str = ""

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "AuditEvent":
        details = d.get("details")
        if not isinstance(details, dict):
            details = {}
        return cls(
            id=str(d.get("id", "")),
            workspace_id=str(d.get("workspace_id", "")),
            actor=str(d.get("actor", "")),
            action=str(d.get("action", "")),
            drive_id=d.get("drive_id"),
            token_type=str(d.get("token_type", "")),
            resource_id=d.get("resource_id"),
            details=details,
            created_at=str(d.get("created_at", "")),
        )
