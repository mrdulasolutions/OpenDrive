CREATE TABLE IF NOT EXISTS oauth_decisions (
    handle_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
CREATE INDEX IF NOT EXISTS idx_oauth_decision_expiry ON oauth_decisions(expires_at);
