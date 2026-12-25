import { extractMarkdownView } from "./markdown-extract";
import { checkPathScope } from "./auth";
import { indexDocumentForSearch } from "./semantic-search";
import { normalizeFolderPrefix, type AuthContext, type FileRecord } from "./types";

export interface DrivePolicy {
  drive_id: string;
  max_revisions: number;
  retention_days: number;
  storage_quota_bytes: number;
  secrets_scan_mode: "off" | "warn" | "block";
}

interface FolderAclRow {
  id: string;
  folder_prefix: string;
  subject_type: "email" | "actor" | "role";
  subject_value: string;
  permission: "deny" | "read" | "read_write" | "admin";
}

interface ApprovalPolicyRow {
  id: string;
  folder_prefix: string;
  require_on_write: number;
  require_on_bulk_delete: number;
  applies_to: "sandbox" | "non_admin" | "all";
  enabled: number;
}

function prefixMatchesPath(prefix: string, path: string): boolean {
  const norm = normalizeFolderPrefix(prefix);
  if (!norm) return true;
  return path === norm || path.startsWith(`${norm}/`);
}

function extractActorEmail(actor: string): string | null {
  if (actor.startsWith("key:user:")) return actor.slice("key:user:".length).toLowerCase();
  const idx = actor.indexOf(":");
  if (idx !== -1) {
    const rest = actor.slice(idx + 1).trim().toLowerCase();
    if (rest.includes("@") || actor.startsWith("user:")) {
      return rest;
    }
  }
  if (actor.includes("@")) {
    return actor.trim().toLowerCase();
  }
  return null;
}

export async function getDrivePolicy(
  db: D1Database,
  workspaceId: string,
  driveId: string
): Promise<DrivePolicy> {
  const row = await db
    .prepare(
      `SELECT drive_id, max_revisions, retention_days, storage_quota_bytes, secrets_scan_mode
       FROM drive_policies
       WHERE drive_id = ? AND workspace_id = ?`
    )
    .bind(driveId, workspaceId)
    .first<DrivePolicy>();

  if (!row) {
    return {
      drive_id: driveId,
      max_revisions: 50,
      retention_days: 30,
      storage_quota_bytes: 0,
      secrets_scan_mode: "warn",
    };
  }

  return {
    drive_id: row.drive_id,
    max_revisions: row.max_revisions,
    retention_days: row.retention_days,
    storage_quota_bytes: row.storage_quota_bytes,
    secrets_scan_mode: row.secrets_scan_mode,
  };
}

async function readRules(db: D1Database, driveId: string) {
  const rows = await db.prepare(
    "SELECT id,folder_prefix,subject_type,subject_value,permission FROM folder_acls WHERE drive_id=?"
  ).bind(driveId).all<FolderAclRow>();
  return rows.results;
}

// Read rules once per batch, even for large listings or a busy event feed.
export async function filterReadablePaths<T extends { path: string }>(
  db: D1Database, auth: AuthContext, driveId: string, items: T[]
): Promise<T[]> {
  const scoped = items.filter((item) => checkPathScope(auth, item.path));
  if (!scoped.length) return [];
  const rules = await readRules(db, driveId);
  return rules.length ? scoped.filter((item) => evaluateRules(rules, auth, item.path, "read").allowed) : scoped;
}

// Check a directory tree against a single set of rules, including the
// issuer's restrictions on delegated passes.
export async function canWritePaths(db: D1Database, auth: AuthContext, driveId: string, paths: string[]) {
  const rules = await readRules(db, driveId);
  return paths.every(path => evaluateRules(rules, auth, path, "write").allowed);
}

export async function checkFolderAcl(
  db: D1Database, auth: AuthContext, driveId: string, path: string, required: "read" | "write"
) {
  return evaluateRules(await readRules(db, driveId), auth, path, required);
}

function evaluateRules(
  rules: FolderAclRow[], auth: AuthContext, path: string, required: "read" | "write"
): { allowed: true } | { allowed: false; message: string; acl_id: string } {

  // Delegating to an AI must not bypass its owner's folder restrictions.
  if (auth.issuer) {
    const owner = evaluateRules(rules, { ...auth, ...auth.issuer, issuer: undefined }, path, required);
    if (!owner.allowed) return owner;
  }
  const actorLower = auth.actor.toLowerCase();
  const actorEmail = extractActorEmail(auth.actor);
  const roleLower = auth.role.toLowerCase();

  const matching = rules.filter((row) => {
    if (!prefixMatchesPath(row.folder_prefix, path)) return false;
    const val = row.subject_value.trim().toLowerCase();
    if (row.subject_type === "actor") return val === actorLower;
    if (row.subject_type === "email") return actorEmail !== null && val === actorEmail;
    if (row.subject_type === "role") return val === roleLower;
    return false;
  });

  if (matching.length === 0) {
    return { allowed: true };
  }

  const specificityRank = (t: FolderAclRow["subject_type"]): number => {
    if (t === "actor") return 3;
    if (t === "email") return 2;
    return 1;
  };

  matching.sort((a, b) => {
    const lenDiff = normalizeFolderPrefix(b.folder_prefix).length - normalizeFolderPrefix(a.folder_prefix).length;
    if (lenDiff !== 0) return lenDiff;
    const specDiff = specificityRank(b.subject_type) - specificityRank(a.subject_type);
    if (specDiff !== 0) return specDiff;
    if (a.permission === "deny" && b.permission !== "deny") return -1;
    if (b.permission === "deny" && a.permission !== "deny") return 1;
    return 0;
  });

  const winner = matching[0];
  if (winner.permission === "deny") {
    return {
      allowed: false,
      acl_id: winner.id,
      message: `Access to '${path}' is denied by folder ACL on '${winner.folder_prefix || "/"}'.`,
    };
  }
  if (required === "write" && winner.permission === "read") {
    return {
      allowed: false,
      acl_id: winner.id,
      message: `Write access to '${path}' is restricted to read-only by folder ACL on '${winner.folder_prefix || "/"}'.`,
    };
  }
  return { allowed: true };
}

export async function checkApprovalGate(
  db: D1Database,
  auth: AuthContext,
  driveId: string,
  path: string,
  kind: "write" | "bulk_delete"
): Promise<{ required: false } | { required: true; policy_id: string; folder_prefix: string }> {
  const rows = await db
    .prepare(
      `SELECT id, folder_prefix, require_on_write, require_on_bulk_delete, applies_to, enabled
       FROM approval_policies
       WHERE drive_id = ? AND enabled = 1`
    )
    .bind(driveId)
    .all<ApprovalPolicyRow>();

  if (rows.results.length === 0) {
    return { required: false };
  }

  const matching = rows.results.filter((row) => {
    if (kind === "write" && row.require_on_write !== 1) return false;
    if (kind === "bulk_delete" && row.require_on_bulk_delete !== 1) return false;
    if (!prefixMatchesPath(row.folder_prefix, path)) return false;

    if (row.applies_to === "sandbox") return auth.tokenType === "sandbox_token";
    if (row.applies_to === "non_admin") return auth.role !== "admin";
    return true; // "all"
  });

  if (matching.length === 0) {
    return { required: false };
  }

  matching.sort(
    (a, b) => normalizeFolderPrefix(b.folder_prefix).length - normalizeFolderPrefix(a.folder_prefix).length
  );

  return {
    required: true,
    policy_id: matching[0].id,
    folder_prefix: matching[0].folder_prefix,
  };
}

export async function enforceDriveQuota(
  db: D1Database,
  driveId: string,
  incomingBytes: number,
  policy: DrivePolicy,
  replacingSizeBytes = 0
): Promise<
  | { ok: true; used_bytes: number; quota_bytes: number }
  | { ok: false; used_bytes: number; quota_bytes: number; message: string }
> {
  if (policy.storage_quota_bytes <= 0) {
    return { ok: true, used_bytes: 0, quota_bytes: 0 };
  }

  const row = await db
    .prepare("SELECT COALESCE(SUM(size_bytes), 0) AS used FROM files WHERE drive_id = ? AND deleted_at IS NULL")
    .bind(driveId)
    .first<{ used: number }>();

  const usedBytes = Number(row?.used ?? 0);
  const projected = Math.max(0, usedBytes - Math.max(0, replacingSizeBytes)) + Math.max(0, incomingBytes);

  if (projected > policy.storage_quota_bytes) {
    return {
      ok: false,
      used_bytes: usedBytes,
      quota_bytes: policy.storage_quota_bytes,
      message: `Drive storage quota exceeded (${projected.toLocaleString()} / ${policy.storage_quota_bytes.toLocaleString()} bytes).`,
    };
  }

  return { ok: true, used_bytes: usedBytes, quota_bytes: policy.storage_quota_bytes };
}

export async function pruneRevisions(
  db: D1Database,
  blobs: R2Bucket,
  driveId: string,
  documentId: string,
  policy: DrivePolicy
): Promise<number> {
  const file = await db
    .prepare("SELECT revision, r2_key FROM files WHERE document_id = ? AND drive_id = ?")
    .bind(documentId, driveId)
    .first<{ revision: number; r2_key: string }>();

  if (!file) return 0;

  const revs = await db
    .prepare(
      `SELECT id, revision, r2_key, created_at
       FROM file_revisions
       WHERE document_id = ?
       ORDER BY revision DESC`
    )
    .bind(documentId)
    .all<{ id: string; revision: number; r2_key: string; created_at: string }>();

  const cutoffMs =
    policy.retention_days > 0 ? Date.now() - policy.retention_days * 24 * 60 * 60 * 1000 : null;

  let pruned = 0;
  for (let idx = 0; idx < revs.results.length; idx++) {
    const rev = revs.results[idx];
    if (rev.revision === file.revision || rev.r2_key === file.r2_key) continue;

    const overMaxCount = policy.max_revisions > 0 && idx >= policy.max_revisions;
    const overRetention = cutoffMs !== null && Date.parse(rev.created_at) < cutoffMs;
    if (!overMaxCount && !overRetention) continue;

    const pinned = await db
      .prepare("SELECT 1 AS pinned FROM drive_snapshot_items WHERE r2_key = ? LIMIT 1")
      .bind(rev.r2_key)
      .first<{ pinned: number }>();
    if (pinned) continue;

    await db.prepare("DELETE FROM file_revisions WHERE id = ?").bind(rev.id).run();

    const stillUsed = await db
      .prepare(
        `SELECT 1 AS used FROM file_revisions WHERE r2_key = ?
         UNION ALL
         SELECT 1 AS used FROM files WHERE r2_key = ?
         LIMIT 1`
      )
      .bind(rev.r2_key, rev.r2_key)
      .first<{ used: number }>();

    if (!stillUsed) {
      await blobs.delete(rev.r2_key);
    }
    pruned++;
  }

  return pruned;
}

export async function postWriteIndexing(
  env: Env,
  driveId: string,
  file: FileRecord,
  bytes: Uint8Array
): Promise<void> {
  try {
    const lower = file.path.toLowerCase();
    const shouldCacheMarkdown =
      file.is_binary === 1 ||
      file.format === "text/csv" ||
      file.format === "text/html" ||
      lower.endsWith(".csv") ||
      lower.endsWith(".html") ||
      lower.endsWith(".htm");

    let searchText = "";

    if (shouldCacheMarkdown) {
      const extracted = await extractMarkdownView({
        env,
        path: file.path,
        format: file.format,
        isBinary: file.is_binary === 1,
        bytes,
      });

      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO file_markdown_cache
         (document_id, drive_id, revision, source_format, extractor, markdown_text, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(document_id) DO UPDATE SET
           drive_id = excluded.drive_id,
           revision = excluded.revision,
           source_format = excluded.source_format,
           extractor = excluded.extractor,
           markdown_text = excluded.markdown_text,
           updated_at = excluded.updated_at`
      )
        .bind(
          file.document_id,
          driveId,
          file.revision,
          file.format,
          extracted.extractor,
          extracted.markdown,
          now
        )
        .run();

      searchText = extracted.markdown;
    } else if (file.is_binary === 0) {
      searchText = new TextDecoder().decode(bytes);
    }

    if (searchText.trim().length > 0) {
      await indexDocumentForSearch({
        env,
        driveId,
        documentId: file.document_id,
        path: file.path,
        text: searchText,
      });
    }
  } catch (err) {
    console.error(
      JSON.stringify({
        message: "post_write_indexing_failed",
        drive_id: driveId,
        document_id: file.document_id,
        error: err instanceof Error ? err.message : String(err),
      })
    );
  }
}
