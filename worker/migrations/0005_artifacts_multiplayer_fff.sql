-- Migration 0005: Cloudflare Artifacts Integration, Agent PR Proposals, Multiplayer & fff Search

-- 1. Links between Cloudflare Artifacts Git repositories and OpenDrive workspaces/drives
CREATE TABLE IF NOT EXISTS artifact_links (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  drive_id TEXT,
  repo_name TEXT NOT NULL UNIQUE,
  parent_repo_name TEXT,
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_artifact_links_ws ON artifact_links(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifact_links_drive ON artifact_links(drive_id);

-- 2. Agent PRs / Fork Proposals backed by Cloudflare Artifacts forks
CREATE TABLE IF NOT EXISTS artifact_proposals (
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
);

CREATE INDEX IF NOT EXISTS idx_artifact_proposals_ws ON artifact_proposals(workspace_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifact_proposals_fork ON artifact_proposals(fork_repo);
