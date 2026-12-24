-- 0002: White-label branding, multi-user/org memberships, and Zero Trust / Tailscale config

CREATE TABLE IF NOT EXISTS org_branding (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  brand_name TEXT NOT NULL DEFAULT 'OpenDrive',
  tagline TEXT NOT NULL DEFAULT 'Shared files for humans & AI',
  accent_color TEXT NOT NULL DEFAULT '#c84b11',
  logo_r2_key TEXT,
  logo_content_type TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  auth_provider TEXT NOT NULL DEFAULT 'api_key',
  created_at TEXT NOT NULL,
  last_seen_at TEXT
);

CREATE TABLE IF NOT EXISTS workspace_members (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('read', 'read_write', 'admin')),
  invited_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL,
  UNIQUE(workspace_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_ws_members_ws ON workspace_members(workspace_id);

CREATE TABLE IF NOT EXISTS network_auth_settings (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  cf_access_enabled INTEGER NOT NULL DEFAULT 0,
  cf_access_team_domain TEXT NOT NULL DEFAULT '',
  cf_access_aud TEXT NOT NULL DEFAULT '',
  cf_access_default_role TEXT NOT NULL DEFAULT 'read' CHECK (cf_access_default_role IN ('read', 'read_write')),
  cf_access_auto_provision INTEGER NOT NULL DEFAULT 0,
  tailscale_enabled INTEGER NOT NULL DEFAULT 0,
  tailscale_mode TEXT NOT NULL DEFAULT 'oidc' CHECK (tailscale_mode IN ('oidc', 'proxy_secret')),
  tailscale_tailnet TEXT NOT NULL DEFAULT '',
  tailscale_oidc_issuer TEXT NOT NULL DEFAULT '',
  tailscale_oidc_aud TEXT NOT NULL DEFAULT '',
  tailscale_proxy_secret_hash TEXT NOT NULL DEFAULT '',
  tailscale_default_role TEXT NOT NULL DEFAULT 'read' CHECK (tailscale_default_role IN ('read', 'read_write')),
  tailscale_auto_provision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
