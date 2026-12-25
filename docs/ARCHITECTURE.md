# OpenDrive Architecture

OpenDrive runs as a single self-contained **Cloudflare Worker** backed by Cloudflare's native storage and coordination primitives, paired with a React/TypeScript Web Console, a single-binary Go CLI/mounter/tray app, and a zero-dependency Python SDK.

## System Overview

| Component | Technology | Responsibility |
| :--- | :--- | :--- |
| **API & Static Web Console** | Cloudflare Workers (Hono + Workers Static Assets) | REST `/v1` API, public share links `/s/:token`, remote Streamable HTTP MCP `/mcp`, and code-split React Web Console (`worker/public`). |
| **Metadata & Governance DB** | Cloudflare D1 (SQLite) | Organizations, workspaces, drives, files, revision log, API keys, scoped sandbox passes, snapshots, webhooks, share links, ACLs, approval gates, quotas, hybrid search chunks, Markdown cache, and audit logs. Auto-initializes on cold start via `worker/src/schema-init.ts`. |
| **Blob & Media Storage** | Cloudflare R2 (`BLOBS`) | Content-addressed revision blobs with native HTTP `Range` streaming and native streaming multipart uploads (`/v1/drives/:id/uploads/*`, 16 MB chunks, up to 5 TiB per file). |
| **Per-Drive Coordinator** | SQLite Durable Object (`DriveCoordinator`) | Atomic per-document revision serialization, monotonic change journal, WebSocket Hibernation fan-out, alarm-driven 1-hour trash GC (snapshot-safe), advisory file leases, live multiplayer presence, `doc.sync` co-editing relay, inline `@agent` comments, Swarm Blackboard, and `fff`-style SQLite FTS5 + frecency + `<64 KB` hot text cache. |
| **Git-Native Drives** | Cloudflare Artifacts (`ARTIFACTS`) | Real Git repositories per drive/project with zero-copy agent forks, short-lived Git tokens, in-Worker `isomorphic-git` commits (`POST /sync-drive`, `POST /commit`), and Hybrid Git + R2 pointers (`*.r2-pointer.json` for files > 5 MB). |
| **Transactional Invites** | Cloudflare Email Service (`EMAIL`) | Optional branded invite emails containing single-use 48-hour invite links (never plaintext permanent keys). |

## Concurrency & Data Safety

1. **Optimistic Concurrency + 3-Way Merge**:
   - Every write claims the next revision atomically via `DriveCoordinator.claimRevision({ documentId, expectedRevision, knownRevision })`.
   - If two writers edit different lines against the same base revision, `worker/src/merge.ts` automatically runs a 3-way line merge and records `merged_from_revision`.
   - Overlapping conflicts preserve the incoming edit in a `.conflict-r<N>-<id>` recovery file and return `409 stale_version` so no work is ever dropped.
2. **Fuzzy-Resilient Edits**:
   - `POST /v1/drives/:driveId/files/:docId/edit` and `POST /files/changeset` attempt exact matching first and fall back to whitespace-normalized line-window anchor matching (`worker/src/outline.ts`) if another writer shifted lines above the target block.
3. **Zero-Extra-Storage Drive Snapshots**:
   - Snapshots store `(snapshot_id, document_id, path, revision, r2_key, sha256)` rows in D1 pointing at immutable R2 revision objects.
   - `DriveCoordinator.alarm()` trash GC checks `drive_snapshot_items` before deleting any R2 key so snapshot-pinned blobs are never pruned.

## Repository Layout

```text
opendrive/
├── wrangler.jsonc            # Root 1-click Cloudflare deploy configuration
├── package.json              # Root build / deploy / test scripts
├── worker/                   # Cloudflare Worker API, DO, MCP, Artifacts, migrations (0001-0008)
├── web/                      # React + Vite + TypeScript Web Console
├── cli/                      # Go CLI, stdio MCP server, macOS/Linux NFSv3, Windows WebDAV, Tray companion
├── sdk/python/               # Zero-dependency sync + async Python SDK
├── scripts/e2e-smoke.mjs     # Live end-to-end smoke test suite
└── .github/workflows/ci.yml  # GitHub Actions CI (Worker, Web, Go cross-build + race, Python)
```
