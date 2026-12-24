-- OpenDrive initial D1 schema
-- Hierarchy: organizations -> workspaces -> drives -> files (with revisions)
-- Security: api_keys (workspace-scoped), sandbox_tokens (drive/folder-scoped, short TTL)

CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  default_drive_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(org_id, slug)
);

CREATE TABLE IF NOT EXISTS drives (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(workspace_id, slug)
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('read', 'read_write', 'admin')),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS sandbox_tokens (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  drive_id TEXT NOT NULL REFERENCES drives(id) ON DELETE CASCADE,
  folder_prefix TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  access TEXT NOT NULL CHECK (access IN ('read', 'read_write')),
  ttl_seconds INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS files (
  document_id TEXT PRIMARY KEY,
  drive_id TEXT NOT NULL REFERENCES drives(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  filename TEXT NOT NULL,
  folder_id TEXT NOT NULL DEFAULT 'root',
  format TEXT NOT NULL DEFAULT 'text/plain',
  is_binary INTEGER NOT NULL DEFAULT 0,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  sha256 TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  external_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  purge_after TEXT
);

CREATE INDEX IF NOT EXISTS idx_files_drive_path ON files(drive_id, path);
CREATE INDEX IF NOT EXISTS idx_files_drive_folder ON files(drive_id, folder_id);
CREATE INDEX IF NOT EXISTS idx_files_drive_deleted ON files(drive_id, deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_files_active_path
  ON files(drive_id, path) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS file_revisions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES files(document_id) ON DELETE CASCADE,
  drive_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  actor TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  merged_from_revision INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE(document_id, revision)
);

CREATE INDEX IF NOT EXISTS idx_revisions_doc ON file_revisions(document_id, revision DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  drive_id TEXT,
  actor TEXT NOT NULL,
  token_type TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_workspace ON audit_events(workspace_id, created_at DESC);
