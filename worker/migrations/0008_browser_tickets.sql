CREATE TABLE IF NOT EXISTS browser_tickets (
  ticket_hash TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  path TEXT NOT NULL,
  token_id TEXT NOT NULL,
  token_type TEXT NOT NULL,
  marker TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_browser_ticket_expiry ON browser_tickets(expires_at);
