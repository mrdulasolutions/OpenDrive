-- Migration 0004: Agent Workspace, Human Collaboration, and Enterprise Governance
-- Adds: Snapshots, Webhooks, Share/Dropbox Links, Per-Folder ACLs, Approval Gates,
--       Drive Policies/Quotas/Retention, Hybrid Search Chunks, and Cached Markdown Views.

-- 1. Drive-Level Snapshots (zero extra R2 storage; points to immutable revision r2_keys)
CREATE TABLE IF NOT EXISTS drive_snapshots (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (drive_id) REFERENCES drives(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_drive_snapshots_drive ON drive_snapshots(drive_id, created_at DESC);

CREATE TABLE IF NOT EXISTS drive_snapshot_items (
  snapshot_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  path TEXT NOT NULL,
  filename TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  format TEXT NOT NULL,
  is_binary INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, document_id),
  FOREIGN KEY (snapshot_id) REFERENCES drive_snapshots(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_snapshot_items_r2 ON drive_snapshot_items(r2_key);

-- 2. Folder Webhooks / Agent Triggers
CREATE TABLE IF NOT EXISTS drive_webhooks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  path_glob TEXT NOT NULL DEFAULT '**/*',
  events_json TEXT NOT NULL DEFAULT '["file.created","file.updated","file.deleted"]',
  secret TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_status INTEGER,
  last_error TEXT,
  last_fired_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (drive_id) REFERENCES drives(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_drive_webhooks_drive ON drive_webhooks(drive_id, enabled);

-- 3. Shareable Expiring Links (Read-only & Upload File Request Dropboxes)
CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('read', 'dropbox')),
  document_id TEXT,
  folder_prefix TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  password_hash TEXT,
  allowed_email_domain TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  max_uses INTEGER,
  use_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (drive_id) REFERENCES drives(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_share_links_drive ON share_links(drive_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_share_links_hash ON share_links(token_hash);

-- 4. Per-Drive / Per-Folder ACLs
CREATE TABLE IF NOT EXISTS folder_acls (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  folder_prefix TEXT NOT NULL DEFAULT '',
  subject_type TEXT NOT NULL CHECK (subject_type IN ('email', 'actor', 'role')),
  subject_value TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('deny', 'read', 'read_write', 'admin')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (drive_id) REFERENCES drives(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_folder_acls_drive ON folder_acls(drive_id, folder_prefix);

-- 5. Human-in-the-Loop Approval Gates & Pending Proposals
CREATE TABLE IF NOT EXISTS approval_policies (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  folder_prefix TEXT NOT NULL DEFAULT '',
  require_on_write INTEGER NOT NULL DEFAULT 1,
  require_on_bulk_delete INTEGER NOT NULL DEFAULT 1,
  applies_to TEXT NOT NULL DEFAULT 'sandbox' CHECK (applies_to IN ('sandbox', 'non_admin', 'all')),
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (drive_id) REFERENCES drives(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_approval_policies_drive ON approval_policies(drive_id, enabled);

CREATE TABLE IF NOT EXISTS pending_approvals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  document_id TEXT,
  path TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('write', 'edit', 'delete', 'bulk_delete')),
  actor TEXT NOT NULL,
  proposed_r2_key TEXT,
  proposed_size_bytes INTEGER NOT NULL DEFAULT 0,
  base_revision INTEGER,
  summary TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (drive_id) REFERENCES drives(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pending_approvals_ws ON pending_approvals(workspace_id, status, created_at DESC);

-- 6. Drive Governance Policies (Revision Retention, Storage Quotas, Secrets Guardrails)
CREATE TABLE IF NOT EXISTS drive_policies (
  drive_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  max_revisions INTEGER NOT NULL DEFAULT 50,
  retention_days INTEGER NOT NULL DEFAULT 30,
  storage_quota_bytes INTEGER NOT NULL DEFAULT 0, -- 0 = unlimited
  secrets_scan_mode TEXT NOT NULL DEFAULT 'warn' CHECK (secrets_scan_mode IN ('off', 'warn', 'block')),
  updated_at TEXT NOT NULL,
  FOREIGN KEY (drive_id) REFERENCES drives(id) ON DELETE CASCADE
);

-- 7. Hybrid Semantic / BM25 Search Chunk Index
CREATE TABLE IF NOT EXISTS search_chunks (
  id TEXT PRIMARY KEY,
  drive_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  path TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  start_line INTEGER NOT NULL DEFAULT 1,
  end_line INTEGER NOT NULL DEFAULT 1,
  content TEXT NOT NULL,
  tokens TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (document_id) REFERENCES files(document_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_search_chunks_drive ON search_chunks(drive_id);
CREATE INDEX IF NOT EXISTS idx_search_chunks_doc ON search_chunks(document_id);

-- 8. Cached Markdown Extractions for Binary / Office / PDF / Image Files
CREATE TABLE IF NOT EXISTS file_markdown_cache (
  document_id TEXT PRIMARY KEY,
  drive_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  source_format TEXT NOT NULL,
  extractor TEXT NOT NULL,
  markdown_text TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (document_id) REFERENCES files(document_id) ON DELETE CASCADE
);
