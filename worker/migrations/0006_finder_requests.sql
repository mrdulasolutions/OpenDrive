CREATE TABLE IF NOT EXISTS finder_requests (
    id TEXT PRIMARY KEY,
    ticket_hash TEXT UNIQUE NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    drive_id TEXT NOT NULL REFERENCES drives(id) ON DELETE CASCADE,
    access TEXT NOT NULL CHECK(access IN ('read', 'read_write')),
    state TEXT NOT NULL DEFAULT 'pending',
    expires_at TEXT NOT NULL
  );
CREATE INDEX IF NOT EXISTS idx_finder_expires ON finder_requests(expires_at);
