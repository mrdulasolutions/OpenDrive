CREATE TABLE IF NOT EXISTS sandbox_issuers (
    token_id TEXT PRIMARY KEY REFERENCES sandbox_tokens(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL REFERENCES api_keys(id)
  );
CREATE INDEX IF NOT EXISTS idx_pass_issuer ON sandbox_issuers(key_id);
