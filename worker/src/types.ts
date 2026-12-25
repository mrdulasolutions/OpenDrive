export type ApiKeyRole = "read" | "read_write" | "admin";
export type SandboxAccess = "read" | "read_write";

export interface AuthContext {
  tokenType: "api_key" | "sandbox_token";
  tokenId: string;
  actor: string;
  workspaceId: string;
  role: ApiKeyRole;
  passkeyId?: string;
  // Internal only. Allows a live socket to recheck its session after upgrade.
  sessionHash?: string;
  // Present only for sandbox_token:
  issuer?: { actor: string; role: ApiKeyRole };
  scopedDriveId?: string;
  scopedFolderPrefix?: string;
  expiresAt?: string;
}

export interface OrganizationRecord {
  id: string;
  name: string;
  slug: string;
  created_at: string;
}

export interface WorkspaceRecord {
  id: string;
  org_id: string;
  name: string;
  slug: string;
  default_drive_id: string | null;
  created_at: string;
}

export interface DriveRecord {
  id: string;
  workspace_id: string;
  name: string;
  slug: string;
  description: string;
  is_default: number;
  created_at: string;
}

export interface FileRecord {
  document_id: string;
  drive_id: string;
  path: string;
  filename: string;
  folder_id: string;
  format: string;
  is_binary: number;
  size_bytes: number;
  revision: number;
  sha256: string;
  r2_key: string;
  external_id: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  purge_after: string | null;
}

export interface FileEntryDTO {
  document_id: string;
  drive_id: string;
  path: string;
  filename: string;
  folder_id: string;
  format: string;
  is_binary: boolean;
  size_bytes: number;
  revision: number;
  sha256: string;
  external_id: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface RevisionRecord {
  id: string;
  document_id: string;
  drive_id: string;
  revision: number;
  size_bytes: number;
  sha256: string;
  r2_key: string;
  actor: string;
  summary: string;
  merged_from_revision: number | null;
  created_at: string;
}

export interface DriveEvent {
  seq: number;
  type:
    | "folder.created"
    | "folder.deleted"
    | "file.created"
    | "file.updated"
    | "file.merged"
    | "file.conflict"
    | "file.deleted"
    | "file.restored"
    | "file.purged"
    | "lease.acquired"
    | "lease.released"
    | "snapshot.created"
    | "snapshot.restored"
    | "approval.created"
    | "approval.approved"
    | "artifact.pushed"
    | "comment.updated"
    | "blackboard.updated";
  drive_id: string;
  document_id: string;
  path: string;
  revision: number;
  actor: string;
  timestamp: string;
  meta?: Record<string, string | number | boolean | null>;
}

export function toFileEntryDTO(row: FileRecord): FileEntryDTO {
  return {
    document_id: row.document_id,
    drive_id: row.drive_id,
    path: row.path,
    filename: row.filename,
    folder_id: row.folder_id,
    format: row.format,
    is_binary: row.is_binary === 1,
    size_bytes: row.size_bytes,
    revision: row.revision,
    sha256: row.sha256,
    external_id: row.external_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    deleted_at: row.deleted_at,
  };
}

export function normalizePath(raw: string): string {
  const cleaned = raw
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\/{2,}/g, "/");
  if (!cleaned || cleaned === "." || cleaned.split("/").some((s) => s === "..")) {
    throw new Error(`Invalid file path: ${raw}`);
  }
  return cleaned;
}

export function normalizeFolderPrefix(raw: string | undefined | null): string {
  if (!raw) return "";
  const cleaned = raw
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\/{2,}/g, "/");
  if (cleaned === "" || cleaned === "." || cleaned === "root") return "";
  if (cleaned.split("/").some((s) => s === "..")) {
    throw new Error(`Invalid folder prefix: ${raw}`);
  }
  return cleaned;
}

// The root has no row. Paths are compared literally, including % and _.
export function parentPaths(path: string): string[] {
  const parents: string[] = [];
  for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
    parents.push(path.slice(0, i));
  }
  return parents;
}

export function splitPath(path: string): { folderId: string; filename: string } {
  const idx = path.lastIndexOf("/");
  if (idx === -1) {
    return { folderId: "root", filename: path };
  }
  return {
    folderId: path.slice(0, idx),
    filename: path.slice(idx + 1),
  };
}

export function inferMimeAndBinary(path: string, contentType?: string | null): { format: string; isBinary: boolean } {
  if (contentType && contentType !== "application/octet-stream") {
    const base = contentType.split(";")[0].trim().toLowerCase();
    const isText =
      base.startsWith("text/") ||
      base === "application/json" ||
      base === "application/xml" ||
      base === "application/javascript" ||
      base === "application/typescript" ||
      base === "application/x-yaml" ||
      base === "application/yaml" ||
      base === "application/toml" ||
      base === "image/svg+xml";
    return { format: base, isBinary: !isText };
  }

  const ext = path.includes(".") ? path.slice(path.lastIndexOf(".") + 1).toLowerCase() : "";
  const textMap: Record<string, string> = {
    md: "text/markdown",
    mdx: "text/markdown",
    txt: "text/plain",
    log: "text/plain",
    csv: "text/csv",
    tsv: "text/tab-separated-values",
    json: "application/json",
    jsonc: "application/json",
    jsonl: "application/x-ndjson",
    yaml: "application/yaml",
    yml: "application/yaml",
    toml: "application/toml",
    xml: "application/xml",
    html: "text/html",
    htm: "text/html",
    css: "text/css",
    scss: "text/x-scss",
    js: "application/javascript",
    mjs: "application/javascript",
    cjs: "application/javascript",
    jsx: "text/jsx",
    ts: "application/typescript",
    tsx: "text/tsx",
    py: "text/x-python",
    go: "text/x-go",
    rs: "text/x-rust",
    rb: "text/x-ruby",
    java: "text/x-java",
    c: "text/x-c",
    h: "text/x-c",
    cpp: "text/x-c++",
    hpp: "text/x-c++",
    sh: "text/x-shellscript",
    bash: "text/x-shellscript",
    zsh: "text/x-shellscript",
    sql: "text/x-sql",
    env: "text/plain",
    gitignore: "text/plain",
    dockerfile: "text/plain",
    svg: "image/svg+xml",
  };
  if (ext in textMap) {
    return { format: textMap[ext], isBinary: false };
  }
  const binaryMap: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    pdf: "application/pdf",
    mp4: "video/mp4",
    webm: "video/webm",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    zip: "application/zip",
    gz: "application/gzip",
    tar: "application/x-tar",
    parquet: "application/vnd.apache.parquet",
    wasm: "application/wasm",
    sqlite: "application/x-sqlite3",
    db: "application/x-sqlite3",
  };
  if (ext in binaryMap) {
    return { format: binaryMap[ext], isBinary: true };
  }
  // Common extensionless text files
  const lowerName = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (
    ["makefile", "dockerfile", "license", "readme", "changelog", ".cursorrules", ".windsurfrules", ".clinerules"].includes(
      lowerName
    )
  ) {
    return { format: "text/plain", isBinary: false };
  }
  return { format: "application/octet-stream", isBinary: true };
}
