-- 0003: Single-use expiring email invites for Cloudflare Email Service

CREATE TABLE IF NOT EXISTS pending_invites (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('read', 'read_write', 'admin')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_invites_ws ON pending_invites(workspace_id, created_at DESC);

ALTER TABLE org_branding ADD COLUMN invite_from_email TEXT NOT NULL DEFAULT '';
