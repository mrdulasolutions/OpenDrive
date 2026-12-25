/**
 * Zero-Config Automatic D1 Schema Initializer.
 *
 * When a user deploys via the 1-click "Deploy to Cloudflare" button, Cloudflare
 * provisions an empty D1 database and runs `npx wrangler deploy` without running
 * `wrangler d1 migrations apply`. This idempotent initializer runs once per Worker
 * isolate cold start if the schema is missing, ensuring a brand-new deployment
 * works immediately on the very first page load with zero CLI commands.
 */

const SCHEMA_STATEMENTS: string[] = [
  // 0001: Core hierarchy, keys, sandbox tokens, files, revisions, audit
  `CREATE TABLE IF NOT EXISTS organizations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    default_drive_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(org_id, slug)
  )`,
  `CREATE TABLE IF NOT EXISTS drives (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE(workspace_id, slug)
  )`,
  `CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('read', 'read_write', 'admin')),
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS sandbox_tokens (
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
  )`,
  `CREATE TABLE IF NOT EXISTS files (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_files_drive_path ON files(drive_id, path)`,
  `CREATE INDEX IF NOT EXISTS idx_files_drive_folder ON files(drive_id, folder_id)`,
  `CREATE INDEX IF NOT EXISTS idx_files_drive_deleted ON files(drive_id, deleted_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_files_active_path ON files(drive_id, path) WHERE deleted_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS file_revisions (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_revisions_doc ON file_revisions(document_id, revision DESC)`,
  `CREATE TABLE IF NOT EXISTS audit_events (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    drive_id TEXT,
    actor TEXT NOT NULL,
    token_type TEXT NOT NULL,
    action TEXT NOT NULL,
    resource_id TEXT,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audit_workspace ON audit_events(workspace_id, created_at DESC)`,

  // 0002 & 0003: Branding, users, members, Zero Trust/Tailscale, email invites
  `CREATE TABLE IF NOT EXISTS org_branding (
    org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    brand_name TEXT NOT NULL DEFAULT 'OpenDrive',
    tagline TEXT NOT NULL DEFAULT 'Shared files for humans & AI',
    accent_color TEXT NOT NULL DEFAULT '#c84b11',
    logo_r2_key TEXT,
    logo_content_type TEXT,
    invite_from_email TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    auth_provider TEXT NOT NULL DEFAULT 'api_key',
    created_at TEXT NOT NULL,
    last_seen_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS workspace_members (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('read', 'read_write', 'admin')),
    invited_by TEXT NOT NULL DEFAULT 'system',
    created_at TEXT NOT NULL,
    UNIQUE(workspace_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ws_members_ws ON workspace_members(workspace_id)`,
  `CREATE TABLE IF NOT EXISTS network_auth_settings (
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
  )`,
  `CREATE TABLE IF NOT EXISTS pending_invites (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_pending_invites_ws ON pending_invites(workspace_id, created_at DESC)`,

  // 0004: Snapshots, webhooks, shares, ACLs, approval gates, policies, search, markdown cache
  `CREATE TABLE IF NOT EXISTS drive_snapshots (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_drive_snapshots_drive ON drive_snapshots(drive_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS drive_snapshot_items (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_snapshot_items_r2 ON drive_snapshot_items(r2_key)`,
  `CREATE TABLE IF NOT EXISTS drive_webhooks (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_drive_webhooks_drive ON drive_webhooks(drive_id, enabled)`,
  `CREATE TABLE IF NOT EXISTS share_links (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_share_links_drive ON share_links(drive_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_share_links_hash ON share_links(token_hash)`,
  `CREATE TABLE IF NOT EXISTS folder_acls (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_folder_acls_drive ON folder_acls(drive_id, folder_prefix)`,
  `CREATE TABLE IF NOT EXISTS approval_policies (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_approval_policies_drive ON approval_policies(drive_id, enabled)`,
  `CREATE TABLE IF NOT EXISTS pending_approvals (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_pending_approvals_ws ON pending_approvals(workspace_id, status, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS drive_policies (
    drive_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    max_revisions INTEGER NOT NULL DEFAULT 50,
    retention_days INTEGER NOT NULL DEFAULT 30,
    storage_quota_bytes INTEGER NOT NULL DEFAULT 0,
    secrets_scan_mode TEXT NOT NULL DEFAULT 'warn' CHECK (secrets_scan_mode IN ('off', 'warn', 'block')),
    updated_at TEXT NOT NULL,
    FOREIGN KEY (drive_id) REFERENCES drives(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS search_chunks (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_search_chunks_drive ON search_chunks(drive_id)`,
  `CREATE INDEX IF NOT EXISTS idx_search_chunks_doc ON search_chunks(document_id)`,
  `CREATE TABLE IF NOT EXISTS file_markdown_cache (
    document_id TEXT PRIMARY KEY,
    drive_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    source_format TEXT NOT NULL,
    extractor TEXT NOT NULL,
    markdown_text TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (document_id) REFERENCES files(document_id) ON DELETE CASCADE
  )`,

  // 0005: Cloudflare Artifacts links & Agent PR proposals
  `CREATE TABLE IF NOT EXISTS artifact_links (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    drive_id TEXT,
    repo_name TEXT NOT NULL UNIQUE,
    parent_repo_name TEXT,
    description TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_links_ws ON artifact_links(workspace_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_links_drive ON artifact_links(drive_id)`,
  `CREATE TABLE IF NOT EXISTS artifact_proposals (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    drive_id TEXT,
    source_repo TEXT NOT NULL,
    fork_repo TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','merged','closed')),
    created_by TEXT NOT NULL,
    sandbox_status TEXT NOT NULL DEFAULT 'none' CHECK (sandbox_status IN ('none','passed','failed')),
    sandbox_output TEXT NOT NULL DEFAULT '',
    comments_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_proposals_ws ON artifact_proposals(workspace_id, status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_proposals_fork ON artifact_proposals(fork_repo)`,
  `CREATE TABLE IF NOT EXISTS finder_requests (
    id TEXT PRIMARY KEY,
    ticket_hash TEXT UNIQUE NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    drive_id TEXT NOT NULL REFERENCES drives(id) ON DELETE CASCADE,
    access TEXT NOT NULL CHECK(access IN ('read', 'read_write')),
    state TEXT NOT NULL DEFAULT 'pending',
    expires_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_finder_expires ON finder_requests(expires_at)`,
  // 0007: Passkeys and revocable browser sessions
  `CREATE TABLE IF NOT EXISTS passkeys (
    id TEXT PRIMARY KEY,
    key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    origin TEXT NOT NULL,
    user_handle TEXT NOT NULL,
    label TEXT NOT NULL,
    public_key TEXT NOT NULL,
    counter INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_passkeys_key ON passkeys(key_id, origin)`,
  `CREATE TABLE IF NOT EXISTS passkey_challenges (
    id TEXT PRIMARY KEY,
    challenge TEXT NOT NULL,
    origin TEXT NOT NULL,
    key_id TEXT REFERENCES api_keys(id) ON DELETE CASCADE,
    user_handle TEXT,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_challenges_expires ON passkey_challenges(expires_at)`,
  `CREATE TABLE IF NOT EXISTS browser_sessions (
    session_hash TEXT PRIMARY KEY,
    passkey_id TEXT NOT NULL REFERENCES passkeys(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_passkey ON browser_sessions(passkey_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_expires ON browser_sessions(expires_at)`,
  // 0008: One-use browser tickets for native downloads and WebSocket upgrades.
  `CREATE TABLE IF NOT EXISTS browser_tickets (
    ticket_hash TEXT PRIMARY KEY,
    origin TEXT NOT NULL,
    path TEXT NOT NULL,
    token_id TEXT NOT NULL,
    token_type TEXT NOT NULL,
    marker TEXT,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_browser_ticket_expiry ON browser_tickets(expires_at)`,
  // 0009: Track the issuing key for scoped passes, including web connectors.
  `CREATE TABLE IF NOT EXISTS sandbox_issuers (
    token_id TEXT PRIMARY KEY REFERENCES sandbox_tokens(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL REFERENCES api_keys(id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_pass_issuer ON sandbox_issuers(key_id)`,
  // 0010: Serialize OAuth decisions across concurrent requests.
  `CREATE TABLE IF NOT EXISTS oauth_decisions (
    handle_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_oauth_decision_expiry ON oauth_decisions(expires_at)`,
  // 0011: Folders exist independently of their contents.
  `CREATE TABLE IF NOT EXISTS drive_folders (
    drive_id TEXT NOT NULL REFERENCES drives(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
    PRIMARY KEY (drive_id, path)
  )`,
  `CREATE TABLE IF NOT EXISTS drive_snapshot_folders (
    snapshot_id TEXT NOT NULL REFERENCES drive_snapshots(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, path)
  )`,
];

let schemaReadyPromise: Promise<void> | null = null;

async function runSchemaBootstrap(db: D1Database): Promise<void> {
  // Fast-path: if both the earliest and latest tables exist, schema is already initialized
  const existing = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM sqlite_master
       WHERE type = 'table' AND name IN ('organizations', 'pending_invites', 'drive_policies', 'artifact_proposals', 'finder_requests', 'passkeys', 'passkey_challenges', 'browser_sessions', 'browser_tickets', 'sandbox_issuers', 'oauth_decisions', 'drive_folders', 'drive_snapshot_folders')`
    )
    .first<{ cnt: number }>();

  if (existing && existing.cnt >= 13) {
    return;
  }

  // Batch idempotent CREATE TABLE / INDEX statements in groups of 15
  for (let i = 0; i < SCHEMA_STATEMENTS.length; i += 15) {
    const batch = SCHEMA_STATEMENTS.slice(i, i + 15).map((sql) => db.prepare(sql));
    await db.batch(batch);
  }

  // Ensure upgrade column exists if org_branding predated migration 0003
  try {
    const cols = await db.prepare("PRAGMA table_info(org_branding)").all<{ name: string }>();
    if (!cols.results.some((c) => c.name === "invite_from_email")) {
      await db
        .prepare("ALTER TABLE org_branding ADD COLUMN invite_from_email TEXT NOT NULL DEFAULT ''")
        .run();
    }
  } catch {
    // Column already present
  }
}

export function ensureSchema(db: D1Database): Promise<void> {
  if (!schemaReadyPromise) {
    schemaReadyPromise = runSchemaBootstrap(db).catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}
