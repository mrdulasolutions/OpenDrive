import { Hono } from "hono";
import {
  canAdmin,
  checkDriveScope,
  checkPathScope,
  checkSandboxWriteAllowed,
  sha256Hex,
} from "../auth";
import {
  compileGlob,
  grepText,
  InvalidPatternError,
  readLineRange,
  type GrepMatch,
} from "../glob";
import {
  checkApprovalGate,
  checkFolderAcl,
  enforceDriveQuota,
  getDrivePolicy,
  postWriteIndexing,
  pruneRevisions,
  type DrivePolicy,
} from "../governance";
import { extractMarkdownView } from "../markdown-extract";
import { makeConflictCopyPath, threeWayMerge } from "../merge";
import { applyBudgetedText, extractOutline, fuzzyReplaceText } from "../outline";
import { applySafeBlobHeaders } from "../safe-serve";
import { scanForSecretsAndPii, type SecretFinding } from "../secrets-guard";
import { removeDocumentFromSearch, runHybridSemanticSearch } from "../semantic-search";
import {
  inferMimeAndBinary,
  normalizeFolderPrefix,
  normalizePath,
  splitPath,
  toFileEntryDTO,
  type AuthContext,
  type FileRecord,
  type RevisionRecord,
} from "../types";
import { dispatchMatchingWebhooks } from "../webhooks";
import type { AppBindings, AppContext, AppVariables } from "./helpers";
import { recordAudit, resolveDrive } from "./helpers";

export const fileRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

const MAX_GREP_FILES_SCANNED = 200;
const MAX_SEARCH_CONTENT_FILES = 60;

function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function parseIntParam(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function parseStrictPositiveInt(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) return null;
  return n;
}

function decodeBase64Bytes(b64: string): Uint8Array | null {
  try {
    const binStr = atob(b64);
    const out = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) out[i] = binStr.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function makeR2Key(driveId: string, docId: string, revision: number): string {
  return `drives/${driveId}/docs/${docId}/r${revision}`;
}

function parseHttpRange(header: string, totalSize: number): { offset: number; length: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m) return null;
  const startStr = m[1];
  const endStr = m[2];
  if (startStr === "" && endStr === "") return null;
  if (startStr === "") {
    const suffix = Math.min(Number(endStr), totalSize);
    return { offset: totalSize - suffix, length: suffix };
  }
  const start = Number(startStr);
  const end = endStr === "" ? totalSize - 1 : Math.min(Number(endStr), totalSize - 1);
  if (start < 0 || start >= totalSize || end < start) return null;
  return { offset: start, length: end - start + 1 };
}

function getRestoreWindowSeconds(env: Env): number {
  const parsed = Number(env.RESTORE_WINDOW_SECONDS || "3600");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 3600;
}

function getBulkDeleteThreshold(env: Env): number {
  const parsed = Number(env.BULK_DELETE_SAFEGUARD_THRESHOLD || "10");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10;
}

function getMaxInlineGrepBytes(env: Env): number {
  const parsed = Number(env.MAX_INLINE_GREP_BYTES || "2097152");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 2_097_152;
}

function runInBackground(c: AppContext, promise: Promise<unknown>): void {
  const safe = promise.catch((err) => {
    console.error(JSON.stringify({ message: "background_task_error", error: String(err) }));
  });
  try {
    c.executionCtx.waitUntil(safe);
  } catch {
    // Direct test invocation without ExecutionContext
  }
}

async function filterReadableByAcl<T extends { path: string }>(
  db: D1Database,
  auth: AuthContext,
  driveId: string,
  items: T[]
): Promise<T[]> {
  if (items.length === 0) return items;
  const hasAcls = await db
    .prepare("SELECT 1 AS any_acl FROM folder_acls WHERE drive_id = ? LIMIT 1")
    .bind(driveId)
    .first<{ any_acl: number }>();
  if (!hasAcls) return items;

  const allowed: T[] = [];
  for (const item of items) {
    const acl = await checkFolderAcl(db, auth, driveId, item.path, "read");
    if (acl.allowed) allowed.push(item);
  }
  return allowed;
}

function checkSecretsGuard(
  c: AppContext,
  isBinary: boolean,
  bytes: Uint8Array,
  policy: DrivePolicy
): { blocked: true; response: Response } | { blocked: false; warnings: SecretFinding[] } {
  if (isBinary || policy.secrets_scan_mode === "off") {
    return { blocked: false, warnings: [] };
  }
  const findings = scanForSecretsAndPii(new TextDecoder().decode(bytes));
  if (findings.length === 0) {
    return { blocked: false, warnings: [] };
  }
  if (policy.secrets_scan_mode === "block") {
    const auth = c.get("auth");
    const allowBypass =
      canAdmin(auth) &&
      (c.req.query("allow_secrets") === "1" || c.req.query("allow_secrets") === "true");
    if (!allowBypass) {
      return {
        blocked: true,
        response: c.json(
          {
            error: "secrets_detected",
            message: "Potential secrets or sensitive PII detected in content.",
            findings,
          },
          422
        ),
      };
    }
  }
  return { blocked: false, warnings: findings };
}

async function stagePendingApproval(params: {
  c: AppContext;
  driveId: string;
  documentId: string | null;
  path: string;
  action: "write" | "edit" | "delete" | "bulk_delete";
  bytes?: Uint8Array;
  baseRevision?: number | null;
  summary: string;
  payload?: Record<string, unknown>;
  policyFolderPrefix: string;
}): Promise<Response> {
  const { c, driveId, documentId, path, action, bytes, baseRevision, summary, payload, policyFolderPrefix } = params;
  const auth = c.get("auth");
  const approvalId = `apr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const now = new Date().toISOString();

  let proposedR2Key: string | null = null;
  let proposedSizeBytes = 0;

  if (bytes) {
    proposedR2Key = `drives/${driveId}/approvals/${approvalId}`;
    proposedSizeBytes = bytes.byteLength;
    await c.env.BLOBS.put(proposedR2Key, bytes, {
      customMetadata: { approval_id: approvalId, path, actor: auth.actor },
    });
  }

  await c.env.DB.prepare(
    `INSERT INTO pending_approvals
     (id, workspace_id, drive_id, document_id, path, action, actor, proposed_r2_key, proposed_size_bytes, base_revision, summary, payload_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
  )
    .bind(
      approvalId,
      auth.workspaceId,
      driveId,
      documentId,
      path,
      action,
      auth.actor,
      proposedR2Key,
      proposedSizeBytes,
      baseRevision ?? null,
      summary,
      JSON.stringify(payload ?? {}),
      now
    )
    .run();

  const stub = c.env.DRIVE_COORDINATOR.getByName(driveId);
  await stub.publishEvent({
    type: "approval.created",
    drive_id: driveId,
    document_id: documentId || approvalId,
    path,
    revision: baseRevision ?? 0,
    actor: auth.actor,
    meta: { approval_id: approvalId, action },
  });

  await recordAudit(c.env.DB, auth, "approval.request", driveId, approvalId, {
    action,
    path,
    policy_folder: policyFolderPrefix || "/",
  });

  return c.json(
    {
      pending_approval: true,
      approval_id: approvalId,
      message: `Change to '${path}' requires admin approval under policy on '${policyFolderPrefix || "/"}' and has been queued.`,
    },
    202
  );
}

/**
 * Helper: find a document by document_id OR exact normalized path.
 */
async function resolveFile(
  db: D1Database,
  driveId: string,
  docIdOrPath: string,
  includeDeleted = false
): Promise<FileRecord | null> {
  const deletedClause = includeDeleted ? "" : "AND deleted_at IS NULL";
  const byId = await db
    .prepare(`SELECT * FROM files WHERE drive_id = ? AND document_id = ? ${deletedClause}`)
    .bind(driveId, docIdOrPath)
    .first<FileRecord>();
  if (byId) return byId;

  try {
    const norm = normalizePath(decodeURIComponent(docIdOrPath));
    return db
      .prepare(`SELECT * FROM files WHERE drive_id = ? AND path = ? ${deletedClause} ORDER BY updated_at DESC LIMIT 1`)
      .bind(driveId, norm)
      .first<FileRecord>();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// GET /v1/drives/:driveId/files — List files (supports folder_id, prefix, cursor, limit, include_deleted)
// ---------------------------------------------------------------------------
fileRoutes.get("/", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const folderId = c.req.query("folder_id");
  const prefix = c.req.query("prefix");
  const includeDeleted = c.req.query("include_deleted") === "true" || c.req.query("include_deleted") === "1";
  const limit = parseIntParam(c.req.query("limit"), 100, 1, 500);
  const offset = parseIntParam(c.req.query("cursor"), 0, 0, 1_000_000);

  const where: string[] = ["drive_id = ?"];
  const binds: unknown[] = [drive.id];

  if (!includeDeleted) {
    where.push("deleted_at IS NULL");
  }
  if (folderId) {
    where.push("folder_id = ?");
    binds.push(folderId === "/" ? "root" : normalizeFolderPrefix(folderId) || "root");
  }
  if (prefix) {
    const normPrefix = normalizeFolderPrefix(prefix);
    if (normPrefix) {
      where.push("(path = ? OR path LIKE ? ESCAPE '\\')");
      binds.push(normPrefix, `${escapeLikePrefix(normPrefix)}/%`);
    }
  }
  if (auth.tokenType === "sandbox_token" && auth.scopedFolderPrefix) {
    where.push("(path = ? OR path LIKE ? ESCAPE '\\')");
    binds.push(auth.scopedFolderPrefix, `${escapeLikePrefix(auth.scopedFolderPrefix)}/%`);
  }

  binds.push(limit + 1, offset);

  const rows = await c.env.DB.prepare(
    `SELECT * FROM files WHERE ${where.join(" AND ")} ORDER BY path ASC LIMIT ? OFFSET ?`
  )
    .bind(...binds)
    .all<FileRecord>();

  const hasMore = rows.results.length > limit;
  const pageRows = await filterReadableByAcl(
    c.env.DB,
    auth,
    drive.id,
    hasMore ? rows.results.slice(0, limit) : rows.results
  );

  return c.json({
    drive_id: drive.id,
    files: pageRows.map(toFileEntryDTO),
    next_cursor: hasMore ? String(offset + limit) : null,
    complete: !hasMore,
  });
});

// ---------------------------------------------------------------------------
// GET /v1/drives/:driveId/files/glob — Ripgrep-style glob search
// ---------------------------------------------------------------------------
fileRoutes.get("/glob", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const pattern = c.req.query("pattern") || "**/*";
  const folderId = c.req.query("folder_id");
  const limit = parseIntParam(c.req.query("limit"), 100, 1, 500);
  const offset = parseIntParam(c.req.query("cursor"), 0, 0, 1_000_000);

  let matcher: (path: string) => boolean;
  try {
    matcher = compileGlob(pattern);
  } catch (err) {
    const msg = err instanceof InvalidPatternError ? err.message : "Invalid glob pattern.";
    return c.json({ error: "bad_request", message: msg }, 400);
  }

  const where: string[] = ["drive_id = ?", "deleted_at IS NULL"];
  const binds: unknown[] = [drive.id];

  if (folderId) {
    const normFolder = normalizeFolderPrefix(folderId);
    if (normFolder) {
      where.push("(folder_id = ? OR path LIKE ? ESCAPE '\\')");
      binds.push(normFolder, `${escapeLikePrefix(normFolder)}/%`);
    } else {
      where.push("folder_id = 'root'");
    }
  }
  if (auth.tokenType === "sandbox_token" && auth.scopedFolderPrefix) {
    where.push("(path = ? OR path LIKE ? ESCAPE '\\')");
    binds.push(auth.scopedFolderPrefix, `${escapeLikePrefix(auth.scopedFolderPrefix)}/%`);
  }

  const rows = await c.env.DB.prepare(
    `SELECT * FROM files WHERE ${where.join(" AND ")} ORDER BY path ASC`
  )
    .bind(...binds)
    .all<FileRecord>();

  const matched = await filterReadableByAcl(
    c.env.DB,
    auth,
    drive.id,
    rows.results.filter((r) => matcher(r.path))
  );
  const slice = matched.slice(offset, offset + limit);
  const hasMore = offset + limit < matched.length;

  return c.json({
    drive_id: drive.id,
    pattern,
    files: slice.map(toFileEntryDTO),
    total_matches: matched.length,
    next_cursor: hasMore ? String(offset + limit) : null,
    complete: !hasMore,
  });
});

// ---------------------------------------------------------------------------
// POST /v1/drives/:driveId/files/grep — Content regex/text search across text files
// ---------------------------------------------------------------------------
fileRoutes.post("/grep", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const body = await c.req.json<{
    pattern?: string;
    glob?: string;
    regex?: boolean;
    case_sensitive?: boolean;
    limit?: number;
    max_tokens?: number;
  }>();

  if (!body.pattern) {
    return c.json({ error: "bad_request", message: "pattern is required." }, 400);
  }

  const maxTotal = parseIntParam(
    body.limit !== undefined ? String(body.limit) : undefined,
    100,
    1,
    500
  );
  const maxBytes = getMaxInlineGrepBytes(c.env);

  let globMatcher: ((path: string) => boolean) | null = null;
  if (body.glob) {
    try {
      globMatcher = compileGlob(body.glob);
    } catch (err) {
      const msg = err instanceof InvalidPatternError ? err.message : "Invalid glob pattern.";
      return c.json({ error: "bad_request", message: msg }, 400);
    }
  }

  // Validate regex upfront before scanning blobs
  try {
    grepText("_", "_", "", body.pattern, {
      regex: body.regex ?? true,
      caseSensitive: body.case_sensitive ?? false,
      maxMatches: 1,
    });
  } catch (err) {
    const msg = err instanceof InvalidPatternError ? err.message : "Invalid search pattern.";
    return c.json({ error: "bad_request", message: msg }, 400);
  }

  const where: string[] = ["drive_id = ?", "deleted_at IS NULL", "is_binary = 0", "size_bytes <= ?"];
  const binds: unknown[] = [drive.id, maxBytes];
  if (auth.tokenType === "sandbox_token" && auth.scopedFolderPrefix) {
    where.push("(path = ? OR path LIKE ? ESCAPE '\\')");
    binds.push(auth.scopedFolderPrefix, `${escapeLikePrefix(auth.scopedFolderPrefix)}/%`);
  }

  const rows = await c.env.DB.prepare(
    `SELECT * FROM files WHERE ${where.join(" AND ")} ORDER BY path ASC`
  )
    .bind(...binds)
    .all<FileRecord>();

  const candidates = await filterReadableByAcl(
    c.env.DB,
    auth,
    drive.id,
    globMatcher ? rows.results.filter((f) => globMatcher!(f.path)) : rows.results
  );

  const matches: GrepMatch[] = [];
  let filesScanned = 0;
  let scanCapped = false;

  for (const file of candidates) {
    if (matches.length >= maxTotal) break;
    if (filesScanned >= MAX_GREP_FILES_SCANNED) {
      scanCapped = true;
      break;
    }
    const obj = await c.env.BLOBS.get(file.r2_key);
    if (!obj) continue;
    filesScanned++;
    const text = await obj.text();
    const fileMatches = grepText(file.document_id, file.path, text, body.pattern, {
      regex: body.regex ?? true,
      caseSensitive: body.case_sensitive ?? false,
      maxMatches: maxTotal - matches.length,
    });
    matches.push(...fileMatches);
  }

  const maxTokens =
    body.max_tokens !== undefined && Number.isFinite(body.max_tokens) && body.max_tokens > 0
      ? Math.floor(body.max_tokens)
      : null;
  let finalMatches = matches;
  let budgetTruncated = false;
  if (maxTokens !== null) {
    const charBudget = maxTokens * 4;
    let used = 0;
    const budgeted: GrepMatch[] = [];
    for (const m of matches) {
      const sz = m.path.length + m.line.length + 40;
      if (budgeted.length > 0 && used + sz > charBudget) {
        budgetTruncated = true;
        break;
      }
      budgeted.push(m);
      used += sz;
    }
    finalMatches = budgeted;
  }

  return c.json({
    drive_id: drive.id,
    pattern: body.pattern,
    files_scanned: filesScanned,
    matches: finalMatches,
    truncated: matches.length >= maxTotal || scanCapped || budgetTruncated,
  });
});

// ---------------------------------------------------------------------------
// GET /v1/drives/:driveId/files/search — Quick path + content keyword search
// ---------------------------------------------------------------------------
fileRoutes.get("/search", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const q = (c.req.query("q") || "").trim();
  if (!q) return c.json({ drive_id: drive.id, results: [] });
  const limit = parseIntParam(c.req.query("limit"), 50, 1, 200);

  const where: string[] = ["drive_id = ?", "deleted_at IS NULL"];
  const binds: unknown[] = [drive.id];
  if (auth.tokenType === "sandbox_token" && auth.scopedFolderPrefix) {
    where.push("(path = ? OR path LIKE ? ESCAPE '\\')");
    binds.push(auth.scopedFolderPrefix, `${escapeLikePrefix(auth.scopedFolderPrefix)}/%`);
  }

  const rows = await c.env.DB.prepare(
    `SELECT * FROM files WHERE ${where.join(" AND ")} ORDER BY updated_at DESC`
  )
    .bind(...binds)
    .all<FileRecord>();

  const needle = q.toLowerCase();
  const maxBytes = getMaxInlineGrepBytes(c.env);
  const results: Array<{
    file: ReturnType<typeof toFileEntryDTO>;
    match_type: "path" | "content";
    snippet?: string;
    line_number?: number;
  }> = [];
  let contentFilesScanned = 0;

  const readableRows = await filterReadableByAcl(c.env.DB, auth, drive.id, rows.results);

  for (const row of readableRows) {
    if (results.length >= limit) break;
    if (row.path.toLowerCase().includes(needle)) {
      results.push({ file: toFileEntryDTO(row), match_type: "path" });
      continue;
    }
    if (
      row.is_binary === 0 &&
      row.size_bytes <= maxBytes &&
      contentFilesScanned < MAX_SEARCH_CONTENT_FILES
    ) {
      contentFilesScanned++;
      const obj = await c.env.BLOBS.get(row.r2_key);
      if (!obj) continue;
      const text = await obj.text();
      const hits = grepText(row.document_id, row.path, text, q, {
        regex: false,
        caseSensitive: false,
        maxMatches: 1,
      });
      if (hits.length > 0) {
        results.push({
          file: toFileEntryDTO(row),
          match_type: "content",
          snippet: hits[0].line.slice(0, 200),
          line_number: hits[0].line_number,
        });
      }
    }
  }

  return c.json({ drive_id: drive.id, query: q, results });
});

// ---------------------------------------------------------------------------
// POST /v1/drives/:driveId/files/semantic-search — Hybrid Semantic + BM25 search
// ---------------------------------------------------------------------------
fileRoutes.post("/semantic-search", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const body = await c.req.json<{ query?: string; folder_prefix?: string; limit?: number }>();
  const query = (body.query || "").trim();
  if (!query) {
    return c.json({ error: "bad_request", message: "query is required." }, 400);
  }

  let folderPrefix: string | undefined;
  if (body.folder_prefix) {
    try {
      folderPrefix = normalizeFolderPrefix(body.folder_prefix) || undefined;
    } catch (err) {
      return c.json({ error: "bad_request", message: String(err) }, 400);
    }
  }

  if (auth.tokenType === "sandbox_token" && auth.scopedFolderPrefix) {
    if (!folderPrefix) {
      folderPrefix = auth.scopedFolderPrefix;
    } else if (
      folderPrefix !== auth.scopedFolderPrefix &&
      !folderPrefix.startsWith(`${auth.scopedFolderPrefix}/`)
    ) {
      return c.json(
        { error: "scope_denied", message: "Requested folder_prefix is outside sandbox scope." },
        403
      );
    }
  }

  const limit = parseIntParam(
    body.limit !== undefined ? String(body.limit) : undefined,
    12,
    1,
    50
  );

  const searchRes = await runHybridSemanticSearch({
    env: c.env,
    driveId: drive.id,
    query,
    folderPrefix,
    limit,
  });

  const filtered = await filterReadableByAcl(c.env.DB, auth, drive.id, searchRes.results);
  return c.json({
    drive_id: drive.id,
    query,
    mode: searchRes.mode,
    results: filtered,
  });
});

// ---------------------------------------------------------------------------
// POST /v1/drives/:driveId/files/bulk-delete — Soft-delete multiple files with safeguard
// ---------------------------------------------------------------------------
fileRoutes.post("/bulk-delete", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const body = await c.req.json<{ document_ids?: string[]; confirm_deletes?: boolean }>();
  const rawIds = body.document_ids || [];
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    return c.json({ error: "bad_request", message: "document_ids array is required." }, 400);
  }
  const ids = Array.from(
    new Set(rawIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0))
  );
  if (ids.length === 0) {
    return c.json({ error: "bad_request", message: "document_ids must contain valid IDs or paths." }, 400);
  }

  const threshold = getBulkDeleteThreshold(c.env);
  if (ids.length >= threshold && !body.confirm_deletes) {
    return c.json(
      {
        error: "confirm_deletes_required",
        message: `Deleting ${ids.length} files exceeds safety threshold (${threshold}). Pass confirm_deletes=true to proceed.`,
        threshold,
        requested: ids.length,
      },
      400
    );
  }
  if (auth.tokenType === "sandbox_token" && ids.length > threshold) {
    return c.json(
      {
        error: "sandbox_bulk_limit",
        message: `Sandbox tokens cannot bulk-delete more than ${threshold} files in one call.`,
      },
      403
    );
  }

  const restoreSec = getRestoreWindowSeconds(c.env);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const purgeAtMs = nowMs + restoreSec * 1000;
  const purgeIso = new Date(purgeAtMs).toISOString();
  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);

  const deleted: string[] = [];
  const denied: Array<{ document_id: string; code: string; message: string }> = [];
  const eligibleFiles: FileRecord[] = [];

  for (const id of ids) {
    const file = await resolveFile(c.env.DB, drive.id, id, false);
    if (!file) continue;
    const perm = checkSandboxWriteAllowed(auth, drive.id, file.path);
    if (!perm.allowed) {
      denied.push({ document_id: file.document_id, code: perm.code, message: perm.message });
      continue;
    }
    const acl = await checkFolderAcl(c.env.DB, auth, drive.id, file.path, "write");
    if (!acl.allowed) {
      denied.push({ document_id: file.document_id, code: "acl_denied", message: acl.message });
      continue;
    }
    eligibleFiles.push(file);
  }

  // Check if any eligible file hits a bulk_delete approval policy
  for (const file of eligibleFiles) {
    const gate = await checkApprovalGate(c.env.DB, auth, drive.id, file.path, "bulk_delete");
    if (gate.required) {
      return stagePendingApproval({
        c,
        driveId: drive.id,
        documentId: null,
        path: eligibleFiles.length === 1 ? eligibleFiles[0].path : `${gate.folder_prefix || "/"} (${eligibleFiles.length} files)`,
        action: "bulk_delete",
        summary: `Bulk delete ${eligibleFiles.length} file(s)`,
        payload: {
          document_ids: eligibleFiles.map((f) => f.document_id),
          paths: eligibleFiles.map((f) => f.path),
        },
        policyFolderPrefix: gate.folder_prefix,
      });
    }
  }

  for (const file of eligibleFiles) {
    await c.env.DB.prepare(
      "UPDATE files SET deleted_at = ?, purge_after = ?, updated_at = ? WHERE document_id = ?"
    )
      .bind(nowIso, purgeIso, nowIso, file.document_id)
      .run();

    await stub.schedulePurge({
      documentId: file.document_id,
      driveId: drive.id,
      path: file.path,
      purgeAtMs,
    });
    await stub.publishEvent({
      type: "file.deleted",
      drive_id: drive.id,
      document_id: file.document_id,
      path: file.path,
      revision: file.revision,
      actor: auth.actor,
    });
    runInBackground(
      c,
      Promise.all([
        stub.removeHotFile(file.path),
        removeDocumentFromSearch(c.env, file.document_id),
        dispatchMatchingWebhooks(c.env.DB, drive.id, "file.deleted", file.path, {
          document_id: file.document_id,
          revision: file.revision,
          actor: auth.actor,
        }),
      ])
    );
    deleted.push(file.document_id);
  }

  return c.json({
    deleted_ids: deleted,
    denied,
    restore_until: purgeIso,
  });
});

// ---------------------------------------------------------------------------
// POST /v1/drives/:driveId/files — Create or upsert a file (JSON or raw binary stream)
// ---------------------------------------------------------------------------
fileRoutes.post("/", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const contentType = c.req.header("Content-Type") || "";
  let rawPath = "";
  let bytes: Uint8Array;
  let declaredFormat: string | undefined;
  let externalId: string | null = null;
  let expectedRevision: number | undefined;
  let summary = "create";
  let mergeEnabled = true;

  if (contentType.includes("application/json")) {
    const body = await c.req.json<{
      path?: string;
      content?: string;
      content_base64?: string;
      format?: string;
      external_id?: string;
      expected_revision?: number;
      summary?: string;
      merge?: boolean;
    }>();
    rawPath = body.path || "";
    declaredFormat = body.format;
    externalId = body.external_id ?? null;
    expectedRevision = body.expected_revision;
    summary = body.summary || "write";
    mergeEnabled = body.merge ?? true;

    if (body.content_base64 !== undefined) {
      const decoded = decodeBase64Bytes(body.content_base64);
      if (!decoded) {
        return c.json({ error: "bad_request", message: "content_base64 is not valid base64." }, 400);
      }
      bytes = decoded;
    } else {
      bytes = new TextEncoder().encode(body.content ?? "");
    }
  } else {
    rawPath = c.req.query("path") || c.req.header("X-OpenDrive-Path") || "";
    declaredFormat = contentType || undefined;
    const revHeader = c.req.header("X-Expected-Revision") || c.req.query("expected_revision");
    if (revHeader) {
      const parsedRev = parseStrictPositiveInt(revHeader);
      if (parsedRev === null) {
        return c.json({ error: "bad_request", message: "expected_revision must be a positive integer." }, 400);
      }
      expectedRevision = parsedRev;
    }
    const buf = await c.req.arrayBuffer();
    bytes = new Uint8Array(buf);
  }

  let path: string;
  try {
    path = normalizePath(rawPath);
  } catch (err) {
    return c.json({ error: "bad_request", message: String(err) }, 400);
  }

  const perm = checkSandboxWriteAllowed(auth, drive.id, path);
  if (!perm.allowed) {
    return c.json({ error: perm.code, message: perm.message }, 403);
  }
  const acl = await checkFolderAcl(c.env.DB, auth, drive.id, path, "write");
  if (!acl.allowed) {
    return c.json({ error: "acl_denied", message: acl.message }, 403);
  }

  // If file already exists at this path, route into unified versioned write
  const existing = await c.env.DB.prepare(
    "SELECT * FROM files WHERE drive_id = ? AND path = ? AND deleted_at IS NULL"
  )
    .bind(drive.id, path)
    .first<FileRecord>();

  if (existing) {
    return performVersionedWrite({
      c,
      driveId: drive.id,
      file: existing,
      incomingBytes: bytes,
      declaredFormat,
      expectedRevision,
      summary,
      mergeEnabled,
    });
  }

  const { folderId, filename } = splitPath(path);
  const { format, isBinary } = inferMimeAndBinary(path, declaredFormat);
  const policy = await getDrivePolicy(c.env.DB, auth.workspaceId, drive.id);

  const secretsCheck = checkSecretsGuard(c, isBinary, bytes, policy);
  if (secretsCheck.blocked) {
    return secretsCheck.response;
  }

  const quota = await enforceDriveQuota(c.env.DB, drive.id, bytes.byteLength, policy);
  if (!quota.ok) {
    return c.json(
      {
        error: "quota_exceeded",
        message: quota.message,
        used_bytes: quota.used_bytes,
        quota_bytes: quota.quota_bytes,
      },
      413
    );
  }

  const gate = await checkApprovalGate(c.env.DB, auth, drive.id, path, "write");
  if (gate.required) {
    return stagePendingApproval({
      c,
      driveId: drive.id,
      documentId: null,
      path,
      action: "write",
      bytes,
      baseRevision: null,
      summary,
      payload: { format: declaredFormat ?? format, external_id: externalId },
      policyFolderPrefix: gate.folder_prefix,
    });
  }

  const docId = `doc_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const claim = await stub.claimRevision({ documentId: docId });
  const rev = claim.nextRevision;
  const r2Key = makeR2Key(drive.id, docId, rev);
  const hash = await sha256Hex(bytes);
  const now = new Date().toISOString();

  await c.env.BLOBS.put(r2Key, bytes, {
    httpMetadata: { contentType: format },
    customMetadata: { document_id: docId, revision: String(rev), sha256: hash },
  });

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO files
       (document_id, drive_id, path, filename, folder_id, format, is_binary, size_bytes, revision, sha256, r2_key, external_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      docId,
      drive.id,
      path,
      filename,
      folderId,
      format,
      isBinary ? 1 : 0,
      bytes.byteLength,
      rev,
      hash,
      r2Key,
      externalId,
      now,
      now
    ),
    c.env.DB.prepare(
      `INSERT INTO file_revisions
       (id, document_id, drive_id, revision, size_bytes, sha256, r2_key, actor, summary, merged_from_revision, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    ).bind(
      crypto.randomUUID(),
      docId,
      drive.id,
      rev,
      bytes.byteLength,
      hash,
      r2Key,
      auth.actor,
      summary,
      now
    ),
  ]);

  await stub.publishEvent({
    type: "file.created",
    drive_id: drive.id,
    document_id: docId,
    path,
    revision: rev,
    actor: auth.actor,
  });

  const created = await c.env.DB.prepare("SELECT * FROM files WHERE document_id = ?")
    .bind(docId)
    .first<FileRecord>();

  if (created) {
    const hotText = !isBinary ? new TextDecoder().decode(bytes) : undefined;
    const outlineJson =
      hotText !== undefined ? JSON.stringify(extractOutline(path, hotText).symbols) : "[]";

    runInBackground(
      c,
      Promise.all([
        stub.indexHotFile({
          documentId: docId,
          path,
          revision: rev,
          sizeBytes: bytes.byteLength,
          content: hotText,
          isDirty: true,
          outlineJson,
        }),
        postWriteIndexing(c.env, drive.id, created, bytes),
        pruneRevisions(c.env.DB, c.env.BLOBS, drive.id, docId, policy),
        dispatchMatchingWebhooks(c.env.DB, drive.id, "file.created", path, {
          document_id: docId,
          revision: rev,
          actor: auth.actor,
          size_bytes: bytes.byteLength,
        }),
      ])
    );
  }

  return c.json(
    {
      file: toFileEntryDTO(created!),
      merged: false,
      ...(secretsCheck.warnings.length > 0 ? { secret_warnings: secretsCheck.warnings } : {}),
    },
    201
  );
});

// ---------------------------------------------------------------------------
// Core Versioned Write + 3-Way Merge + Conflict Copy Engine
// ---------------------------------------------------------------------------
async function performVersionedWrite(params: {
  c: import("./helpers").AppContext;
  driveId: string;
  file: FileRecord;
  incomingBytes: Uint8Array;
  declaredFormat?: string;
  expectedRevision?: number;
  summary: string;
  mergeEnabled: boolean;
  approvalAction?: "write" | "edit";
}): Promise<Response> {
  const {
    c,
    driveId,
    file,
    incomingBytes,
    declaredFormat,
    expectedRevision,
    summary,
    mergeEnabled,
    approvalAction = "write",
  } = params;
  const auth = c.get("auth");
  const policy = await getDrivePolicy(c.env.DB, auth.workspaceId, driveId);

  const secretsCheck = checkSecretsGuard(c, file.is_binary === 1, incomingBytes, policy);
  if (secretsCheck.blocked) {
    return secretsCheck.response;
  }

  const quota = await enforceDriveQuota(
    c.env.DB,
    driveId,
    incomingBytes.byteLength,
    policy,
    file.size_bytes
  );
  if (!quota.ok) {
    return c.json(
      {
        error: "quota_exceeded",
        message: quota.message,
        used_bytes: quota.used_bytes,
        quota_bytes: quota.quota_bytes,
      },
      413
    );
  }

  const gate = await checkApprovalGate(c.env.DB, auth, driveId, file.path, "write");
  if (gate.required) {
    return stagePendingApproval({
      c,
      driveId,
      documentId: file.document_id,
      path: file.path,
      action: approvalAction,
      bytes: incomingBytes,
      baseRevision: expectedRevision ?? file.revision,
      summary,
      payload: { format: declaredFormat },
      policyFolderPrefix: gate.folder_prefix,
    });
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(driveId);

  let finalBytes = incomingBytes;
  let merged = false;
  let mergedFromRevision: number | null = null;

  // Attempt atomic revision claim (seeded with D1's known revision if DO state was cold)
  const claim = await stub.claimRevision({
    documentId: file.document_id,
    expectedRevision,
    knownRevision: file.revision,
  });

  let nextRevision: number;

  if (!claim.ok) {
    // Concurrent edit detected: expectedRevision != currentRevision
    const isText = file.is_binary === 0;
    if (mergeEnabled && isText && expectedRevision !== undefined && expectedRevision > 0) {
      // Load base revision and current revision from R2 for 3-way merge
      const baseRevRow = await c.env.DB.prepare(
        "SELECT r2_key FROM file_revisions WHERE document_id = ? AND revision = ?"
      )
        .bind(file.document_id, expectedRevision)
        .first<{ r2_key: string }>();

      const [baseObj, currentObj] = await Promise.all([
        baseRevRow ? c.env.BLOBS.get(baseRevRow.r2_key) : Promise.resolve(null),
        c.env.BLOBS.get(file.r2_key),
      ]);

      if (baseObj && currentObj) {
        const baseText = await baseObj.text();
        const currentText = await currentObj.text();
        const incomingText = new TextDecoder().decode(incomingBytes);

        const mergeRes = threeWayMerge(
          baseText,
          currentText,
          incomingText,
          `rev-${claim.currentRevision}`,
          auth.actor
        );

        if (mergeRes.merged && !mergeRes.conflict) {
          finalBytes = new TextEncoder().encode(mergeRes.content);
          merged = true;
          mergedFromRevision = expectedRevision;
          const forcedClaim = await stub.claimRevision({
            documentId: file.document_id,
            allowStale: true,
            knownRevision: file.revision,
          });
          nextRevision = forcedClaim.nextRevision;
        } else {
          // Overlapping conflict — preserve incoming edit as a conflict recovery copy so nothing is lost
          const conflictInfo = await saveConflictCopy(
            c,
            driveId,
            file,
            incomingBytes,
            expectedRevision,
            claim.currentRevision
          );
          return c.json(
            {
              error: "stale_version",
              message: `Concurrent edit conflict on '${file.path}' (expected rev ${expectedRevision}, current rev ${claim.currentRevision}). Your edit was preserved in conflict copy '${conflictInfo.path}'.`,
              document_id: file.document_id,
              current_revision: claim.currentRevision,
              expected_revision: expectedRevision,
              conflict_document_id: conflictInfo.document_id,
              conflict_path: conflictInfo.path,
            },
            409
          );
        }
      } else {
        const conflictInfo = await saveConflictCopy(
          c,
          driveId,
          file,
          incomingBytes,
          expectedRevision,
          claim.currentRevision
        );
        return c.json(
          {
            error: "stale_version",
            message: `Stale version on '${file.path}' (expected rev ${expectedRevision}, current rev ${claim.currentRevision}).`,
            document_id: file.document_id,
            current_revision: claim.currentRevision,
            expected_revision: expectedRevision,
            conflict_document_id: conflictInfo.document_id,
            conflict_path: conflictInfo.path,
          },
          409
        );
      }
    } else {
      // Binary file or merge=false: save conflict copy and return 409 stale_version
      const conflictInfo = await saveConflictCopy(
        c,
        driveId,
        file,
        incomingBytes,
        expectedRevision ?? 0,
        claim.currentRevision
      );
      return c.json(
        {
          error: "stale_version",
          message: `Stale version on '${file.path}' (expected rev ${expectedRevision}, current rev ${claim.currentRevision}). Conflict copy saved at '${conflictInfo.path}'.`,
          document_id: file.document_id,
          current_revision: claim.currentRevision,
          expected_revision: expectedRevision,
          conflict_document_id: conflictInfo.document_id,
          conflict_path: conflictInfo.path,
        },
        409
      );
    }
  } else {
    nextRevision = claim.nextRevision;
  }

  const format = declaredFormat && declaredFormat !== "application/octet-stream" ? declaredFormat : file.format;
  const r2Key = makeR2Key(driveId, file.document_id, nextRevision);
  const hash = await sha256Hex(finalBytes);
  const now = new Date().toISOString();

  await c.env.BLOBS.put(r2Key, finalBytes, {
    httpMetadata: { contentType: format },
    customMetadata: {
      document_id: file.document_id,
      revision: String(nextRevision),
      sha256: hash,
    },
  });

  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE files
       SET format = ?, size_bytes = ?, revision = ?, sha256 = ?, r2_key = ?, updated_at = ?
       WHERE document_id = ?`
    ).bind(format, finalBytes.byteLength, nextRevision, hash, r2Key, now, file.document_id),
    c.env.DB.prepare(
      `INSERT INTO file_revisions
       (id, document_id, drive_id, revision, size_bytes, sha256, r2_key, actor, summary, merged_from_revision, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      crypto.randomUUID(),
      file.document_id,
      driveId,
      nextRevision,
      finalBytes.byteLength,
      hash,
      r2Key,
      auth.actor,
      merged ? `auto-merged from r${mergedFromRevision}: ${summary}` : summary,
      mergedFromRevision,
      now
    ),
  ]);

  await stub.publishEvent({
    type: merged ? "file.merged" : "file.updated",
    drive_id: driveId,
    document_id: file.document_id,
    path: file.path,
    revision: nextRevision,
    actor: auth.actor,
    meta: merged ? { merged_from_revision: mergedFromRevision } : undefined,
  });

  const updated = await c.env.DB.prepare("SELECT * FROM files WHERE document_id = ?")
    .bind(file.document_id)
    .first<FileRecord>();

  if (updated) {
    const hotText = updated.is_binary === 0 ? new TextDecoder().decode(finalBytes) : undefined;
    const outlineJson =
      hotText !== undefined ? JSON.stringify(extractOutline(file.path, hotText).symbols) : "[]";

    runInBackground(
      c,
      Promise.all([
        stub.indexHotFile({
          documentId: file.document_id,
          path: file.path,
          revision: nextRevision,
          sizeBytes: finalBytes.byteLength,
          content: hotText,
          isDirty: true,
          outlineJson,
        }),
        postWriteIndexing(c.env, driveId, updated, finalBytes),
        pruneRevisions(c.env.DB, c.env.BLOBS, driveId, file.document_id, policy),
        dispatchMatchingWebhooks(c.env.DB, driveId, "file.updated", file.path, {
          document_id: file.document_id,
          revision: nextRevision,
          actor: auth.actor,
          size_bytes: finalBytes.byteLength,
          merged,
        }),
      ])
    );
  }

  return c.json({
    file: toFileEntryDTO(updated!),
    merged,
    merged_from_revision: mergedFromRevision,
    ...(secretsCheck.warnings.length > 0 ? { secret_warnings: secretsCheck.warnings } : {}),
  });
}

async function saveConflictCopy(
  c: import("./helpers").AppContext,
  driveId: string,
  original: FileRecord,
  bytes: Uint8Array,
  expectedRevision: number,
  currentRevision: number
): Promise<{ document_id: string; path: string }> {
  const auth = c.get("auth");
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 6);
  const conflictPath = makeConflictCopyPath(original.path, currentRevision, suffix);
  const { folderId, filename } = splitPath(conflictPath);
  const docId = `doc_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const stub = c.env.DRIVE_COORDINATOR.getByName(driveId);
  const claim = await stub.claimRevision({ documentId: docId });
  const r2Key = makeR2Key(driveId, docId, claim.nextRevision);
  const hash = await sha256Hex(bytes);
  const now = new Date().toISOString();

  await c.env.BLOBS.put(r2Key, bytes, {
    httpMetadata: { contentType: original.format },
  });

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO files
       (document_id, drive_id, path, filename, folder_id, format, is_binary, size_bytes, revision, sha256, r2_key, external_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    ).bind(
      docId,
      driveId,
      conflictPath,
      filename,
      folderId,
      original.format,
      original.is_binary,
      bytes.byteLength,
      claim.nextRevision,
      hash,
      r2Key,
      now,
      now
    ),
    c.env.DB.prepare(
      `INSERT INTO file_revisions
       (id, document_id, drive_id, revision, size_bytes, sha256, r2_key, actor, summary, merged_from_revision, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      crypto.randomUUID(),
      docId,
      driveId,
      claim.nextRevision,
      bytes.byteLength,
      hash,
      r2Key,
      auth.actor,
      `conflict copy of ${original.path} (expected r${expectedRevision}, current r${currentRevision})`,
      expectedRevision,
      now
    ),
  ]);

  await stub.publishEvent({
    type: "file.conflict",
    drive_id: driveId,
    document_id: docId,
    path: conflictPath,
    revision: claim.nextRevision,
    actor: auth.actor,
    meta: {
      source_document_id: original.document_id,
      source_path: original.path,
      expected_revision: expectedRevision,
      current_revision: currentRevision,
    },
  });

  return { document_id: docId, path: conflictPath };
}

// ---------------------------------------------------------------------------
// GET /v1/drives/:driveId/files/:docId — Metadata
// ---------------------------------------------------------------------------
fileRoutes.get("/:docId", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const file = await resolveFile(c.env.DB, drive.id, c.req.param("docId")!, true);
  if (!file) return c.json({ error: "not_found", message: "File not found." }, 404);
  if (!checkPathScope(auth, file.path)) {
    return c.json({ error: "scope_denied", message: "Path is outside sandbox folder scope." }, 403);
  }
  const acl = await checkFolderAcl(c.env.DB, auth, drive.id, file.path, "read");
  if (!acl.allowed) {
    return c.json({ error: "acl_denied", message: acl.message }, 403);
  }

  return c.json({ file: toFileEntryDTO(file) });
});

// ---------------------------------------------------------------------------
// GET /v1/drives/:driveId/files/:docId/content — Lazy byte-range or line-range read
// ---------------------------------------------------------------------------
fileRoutes.get("/:docId/content", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const file = await resolveFile(c.env.DB, drive.id, c.req.param("docId")!, false);
  if (!file) return c.json({ error: "not_found", message: "File not found." }, 404);
  if (!checkPathScope(auth, file.path)) {
    return c.json({ error: "scope_denied", message: "Path is outside sandbox folder scope." }, 403);
  }
  const acl = await checkFolderAcl(c.env.DB, auth, drive.id, file.path, "read");
  if (!acl.allowed) {
    return c.json({ error: "acl_denied", message: acl.message }, 403);
  }

  // Optional revision override (?revision=2)
  let r2Key = file.r2_key;
  let sizeBytes = file.size_bytes;
  let revision = file.revision;
  let sha256 = file.sha256;
  const revParam = c.req.query("revision");
  if (revParam) {
    const revNum = parseStrictPositiveInt(revParam);
    if (revNum === null) {
      return c.json({ error: "bad_request", message: "revision must be a positive integer." }, 400);
    }
    const revRow = await c.env.DB.prepare(
      "SELECT r2_key, size_bytes, revision, sha256 FROM file_revisions WHERE document_id = ? AND revision = ?"
    )
      .bind(file.document_id, revNum)
      .first<{ r2_key: string; size_bytes: number; revision: number; sha256: string }>();
    if (!revRow) return c.json({ error: "not_found", message: `Revision ${revParam} not found.` }, 404);
    r2Key = revRow.r2_key;
    sizeBytes = revRow.size_bytes;
    revision = revRow.revision;
    sha256 = revRow.sha256;
  }

  const maxTokensRaw = c.req.query("max_tokens");
  let maxTokens: number | undefined;
  if (maxTokensRaw !== undefined && maxTokensRaw !== "") {
    const parsed = parseStrictPositiveInt(maxTokensRaw);
    if (parsed === null) {
      return c.json({ error: "bad_request", message: "max_tokens must be a positive integer." }, 400);
    }
    maxTokens = parsed;
  }

  // 0) Extracted Markdown view (?view=markdown) for PDF/Office/Images/CSV/HTML/Code
  if (c.req.query("view") === "markdown") {
    const cached = await c.env.DB.prepare(
      "SELECT revision, extractor, markdown_text FROM file_markdown_cache WHERE document_id = ? AND revision = ?"
    )
      .bind(file.document_id, revision)
      .first<{ revision: number; extractor: string; markdown_text: string }>();

    if (cached) {
      const budgeted = applyBudgetedText(cached.markdown_text, maxTokens);
      return c.json({
        document_id: file.document_id,
        path: file.path,
        revision: cached.revision,
        extractor: cached.extractor,
        markdown: budgeted.text,
        truncated: budgeted.truncated,
      });
    }

    const obj = await c.env.BLOBS.get(r2Key);
    if (!obj) return c.json({ error: "not_found", message: "Blob missing in R2." }, 404);
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const extracted = await extractMarkdownView({
      env: c.env,
      path: file.path,
      format: file.format,
      isBinary: file.is_binary === 1,
      bytes,
    });

    if (revision === file.revision) {
      const now = new Date().toISOString();
      runInBackground(
        c,
        c.env.DB.prepare(
          `INSERT INTO file_markdown_cache
           (document_id, drive_id, revision, source_format, extractor, markdown_text, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(document_id) DO UPDATE SET
             revision = excluded.revision,
             source_format = excluded.source_format,
             extractor = excluded.extractor,
             markdown_text = excluded.markdown_text,
             updated_at = excluded.updated_at`
        )
          .bind(
            file.document_id,
            drive.id,
            revision,
            file.format,
            extracted.extractor,
            extracted.markdown,
            now
          )
          .run()
      );
    }

    const budgetedMd = applyBudgetedText(extracted.markdown, maxTokens);
    return c.json({
      document_id: file.document_id,
      path: file.path,
      revision,
      extractor: extracted.extractor,
      markdown: budgetedMd.text,
      truncated: budgetedMd.truncated,
    });
  }

  const raw = c.req.query("raw") === "1" || c.req.query("raw") === "true";
  const rangeHeader = c.req.header("Range");
  const offsetParam = c.req.query("offset");
  const lengthParam = c.req.query("length");

  // 1) Streaming HTTP Range or explicit byte offset/length (ideal for mounts, video, Parquet)
  if (rangeHeader || offsetParam !== undefined || raw) {
    let range: { offset: number; length: number } | undefined;
    if (rangeHeader && sizeBytes > 0) {
      const parsed = parseHttpRange(rangeHeader, sizeBytes);
      if (!parsed) {
        return new Response("Range Not Satisfiable", {
          status: 416,
          headers: { "Content-Range": `bytes */${sizeBytes}` },
        });
      }
      range = parsed;
    } else if (offsetParam !== undefined) {
      const parsedOffset = Number(offsetParam);
      if (!Number.isFinite(parsedOffset) || parsedOffset < 0) {
        return c.json({ error: "bad_request", message: "offset must be a non-negative integer." }, 400);
      }
      const offset = Math.floor(parsedOffset);
      let length = Math.max(0, sizeBytes - offset);
      if (lengthParam !== undefined) {
        const parsedLen = Number(lengthParam);
        if (!Number.isFinite(parsedLen) || parsedLen < 0) {
          return c.json({ error: "bad_request", message: "length must be a non-negative integer." }, 400);
        }
        length = Math.min(Math.floor(parsedLen), length);
      }
      range = { offset, length };
    }

    const obj = await c.env.BLOBS.get(r2Key, range ? { range } : undefined);
    if (!obj) return c.json({ error: "not_found", message: "Blob missing in R2." }, 404);

    const headers = new Headers();
    applySafeBlobHeaders(headers, file.format, file.filename);
    headers.set("Accept-Ranges", "bytes");
    headers.set("ETag", `"${sha256}"`);
    headers.set("X-OpenDrive-Revision", String(revision));
    headers.set("X-OpenDrive-Document-Id", file.document_id);

    if (range) {
      const endByte = range.length > 0 ? range.offset + range.length - 1 : range.offset;
      headers.set("Content-Range", `bytes ${range.offset}-${endByte}/${sizeBytes}`);
      headers.set("Content-Length", String(range.length));
      return new Response(obj.body, { status: 206, headers });
    }

    headers.set("Content-Length", String(sizeBytes));
    return new Response(obj.body, { status: 200, headers });
  }

  // 2) Structured JSON line-range read (agent-native SDK & MCP read)
  if (file.is_binary === 1) {
    return c.json({
      document_id: file.document_id,
      path: file.path,
      revision,
      format: file.format,
      is_binary: true,
      size_bytes: sizeBytes,
      message: "Binary file; pass ?raw=1 or Range/offset+length headers to stream bytes.",
    });
  }

  const obj = await c.env.BLOBS.get(r2Key);
  if (!obj) return c.json({ error: "not_found", message: "Blob missing in R2." }, 404);
  const fullText = await obj.text();

  const startLineRaw = c.req.query("start_line");
  const lineCountRaw = c.req.query("line_count");
  let startLine = 1;
  if (startLineRaw !== undefined && startLineRaw !== "") {
    const parsed = parseStrictPositiveInt(startLineRaw);
    if (parsed === null) {
      return c.json({ error: "bad_request", message: "start_line must be a positive integer." }, 400);
    }
    startLine = parsed;
  }
  let lineCount: number | undefined;
  if (lineCountRaw !== undefined && lineCountRaw !== "") {
    const parsed = parseStrictPositiveInt(lineCountRaw);
    if (parsed === null) {
      return c.json({ error: "bad_request", message: "line_count must be a positive integer." }, 400);
    }
    lineCount = parsed;
  }
  const slice = readLineRange(fullText, startLine, lineCount);
  const budgeted = applyBudgetedText(slice.text, maxTokens);

  return c.json({
    document_id: file.document_id,
    path: file.path,
    revision,
    format: file.format,
    size_bytes: sizeBytes,
    ...slice,
    text: budgeted.text,
    truncated: slice.truncated || budgeted.truncated,
    ...(maxTokens !== undefined ? { estimated_tokens: budgeted.estimated_tokens } : {}),
  });
});

// ---------------------------------------------------------------------------
// GET /v1/drives/:driveId/files/:docId/diff?from=<rev>&to=<rev>
// ---------------------------------------------------------------------------
fileRoutes.get("/:docId/diff", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const file = await resolveFile(c.env.DB, drive.id, c.req.param("docId")!, true);
  if (!file) return c.json({ error: "not_found", message: "File not found." }, 404);
  if (!checkPathScope(auth, file.path)) {
    return c.json({ error: "scope_denied", message: "Path is outside sandbox folder scope." }, 403);
  }
  const acl = await checkFolderAcl(c.env.DB, auth, drive.id, file.path, "read");
  if (!acl.allowed) {
    return c.json({ error: "acl_denied", message: acl.message }, 403);
  }

  const toParam = c.req.query("to");
  const fromParam = c.req.query("from");
  const toRev = toParam ? parseStrictPositiveInt(toParam) : file.revision;
  if (toRev === null) {
    return c.json({ error: "bad_request", message: "to must be a positive integer." }, 400);
  }
  const fromRev = fromParam ? parseStrictPositiveInt(fromParam) : Math.max(1, toRev - 1);
  if (fromRev === null) {
    return c.json({ error: "bad_request", message: "from must be a positive integer." }, 400);
  }

  const [fromRow, toRow] = await Promise.all([
    c.env.DB.prepare("SELECT r2_key, revision FROM file_revisions WHERE document_id = ? AND revision = ?")
      .bind(file.document_id, fromRev)
      .first<{ r2_key: string; revision: number }>(),
    c.env.DB.prepare("SELECT r2_key, revision FROM file_revisions WHERE document_id = ? AND revision = ?")
      .bind(file.document_id, toRev)
      .first<{ r2_key: string; revision: number }>(),
  ]);

  if (!fromRow) return c.json({ error: "not_found", message: `Revision ${fromRev} not found.` }, 404);
  if (!toRow) return c.json({ error: "not_found", message: `Revision ${toRev} not found.` }, 404);

  if (file.is_binary === 1) {
    return c.json({
      document_id: file.document_id,
      path: file.path,
      from_revision: fromRev,
      to_revision: toRev,
      from_text: "",
      to_text: "",
      is_binary: true,
    });
  }

  const [fromObj, toObj] = await Promise.all([
    c.env.BLOBS.get(fromRow.r2_key),
    c.env.BLOBS.get(toRow.r2_key),
  ]);
  const fromText = fromObj ? await fromObj.text() : "";
  const toText = toObj ? await toObj.text() : "";

  return c.json({
    document_id: file.document_id,
    path: file.path,
    from_revision: fromRev,
    to_revision: toRev,
    from_text: fromText,
    to_text: toText,
    is_binary: false,
  });
});

// ---------------------------------------------------------------------------
// POST /v1/drives/:driveId/files/:docId/revert — Restore a historical revision as a new write
// ---------------------------------------------------------------------------
fileRoutes.post("/:docId/revert", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const file = await resolveFile(c.env.DB, drive.id, c.req.param("docId")!, false);
  if (!file) return c.json({ error: "not_found", message: "File not found." }, 404);

  const perm = checkSandboxWriteAllowed(auth, drive.id, file.path);
  if (!perm.allowed) {
    return c.json({ error: perm.code, message: perm.message }, 403);
  }
  const acl = await checkFolderAcl(c.env.DB, auth, drive.id, file.path, "write");
  if (!acl.allowed) {
    return c.json({ error: "acl_denied", message: acl.message }, 403);
  }

  const body = await c.req.json<{ revision?: number; summary?: string }>();
  const targetRev = body.revision !== undefined ? parseStrictPositiveInt(String(body.revision)) : null;
  if (targetRev === null) {
    return c.json({ error: "bad_request", message: "revision must be a positive integer." }, 400);
  }

  const revRow = await c.env.DB.prepare(
    "SELECT r2_key, revision FROM file_revisions WHERE document_id = ? AND revision = ?"
  )
    .bind(file.document_id, targetRev)
    .first<{ r2_key: string; revision: number }>();

  if (!revRow) {
    return c.json({ error: "not_found", message: `Revision ${targetRev} not found.` }, 404);
  }

  const obj = await c.env.BLOBS.get(revRow.r2_key);
  if (!obj) {
    return c.json({ error: "not_found", message: "Historical revision blob missing in R2." }, 404);
  }
  const bytes = new Uint8Array(await obj.arrayBuffer());

  return performVersionedWrite({
    c,
    driveId: drive.id,
    file,
    incomingBytes: bytes,
    summary: (body.summary || `reverted to r${targetRev}`).trim(),
    mergeEnabled: false,
    approvalAction: "write",
  });
});

// ---------------------------------------------------------------------------
// PUT /v1/drives/:driveId/files/:docId — Full update with revision check & 3-way merge
// ---------------------------------------------------------------------------
fileRoutes.put("/:docId", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const file = await resolveFile(c.env.DB, drive.id, c.req.param("docId")!, false);
  if (!file) return c.json({ error: "not_found", message: "File not found." }, 404);

  const perm = checkSandboxWriteAllowed(auth, drive.id, file.path);
  if (!perm.allowed) {
    return c.json({ error: perm.code, message: perm.message }, 403);
  }
  const acl = await checkFolderAcl(c.env.DB, auth, drive.id, file.path, "write");
  if (!acl.allowed) {
    return c.json({ error: "acl_denied", message: acl.message }, 403);
  }

  const contentType = c.req.header("Content-Type") || "";
  let bytes: Uint8Array;
  let expectedRevision: number | undefined;
  let summary = "update";
  let mergeEnabled = true;
  let declaredFormat: string | undefined;

  if (contentType.includes("application/json")) {
    const body = await c.req.json<{
      content?: string;
      content_base64?: string;
      expected_revision?: number;
      summary?: string;
      merge?: boolean;
      format?: string;
    }>();
    expectedRevision = body.expected_revision;
    summary = body.summary || "update";
    mergeEnabled = body.merge ?? true;
    declaredFormat = body.format;

    if (body.content_base64 !== undefined) {
      const decoded = decodeBase64Bytes(body.content_base64);
      if (!decoded) {
        return c.json({ error: "bad_request", message: "content_base64 is not valid base64." }, 400);
      }
      bytes = decoded;
    } else {
      bytes = new TextEncoder().encode(body.content ?? "");
    }
  } else {
    const revHeader = c.req.header("X-Expected-Revision") || c.req.query("expected_revision");
    if (revHeader) {
      const parsedRev = parseStrictPositiveInt(revHeader);
      if (parsedRev === null) {
        return c.json({ error: "bad_request", message: "expected_revision must be a positive integer." }, 400);
      }
      expectedRevision = parsedRev;
    }
    mergeEnabled = c.req.query("merge") !== "false";
    declaredFormat = contentType || undefined;
    bytes = new Uint8Array(await c.req.arrayBuffer());
  }

  return performVersionedWrite({
    c,
    driveId: drive.id,
    file,
    incomingBytes: bytes,
    declaredFormat,
    expectedRevision,
    summary,
    mergeEnabled,
  });
});

// ---------------------------------------------------------------------------
// POST /v1/drives/:driveId/files/:docId/edit — Targeted in-place text edit (old_text -> new_text or line range)
// ---------------------------------------------------------------------------
fileRoutes.post("/:docId/edit", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const file = await resolveFile(c.env.DB, drive.id, c.req.param("docId")!, false);
  if (!file) return c.json({ error: "not_found", message: "File not found." }, 404);

  const perm = checkSandboxWriteAllowed(auth, drive.id, file.path);
  if (!perm.allowed) {
    return c.json({ error: perm.code, message: perm.message }, 403);
  }
  const acl = await checkFolderAcl(c.env.DB, auth, drive.id, file.path, "write");
  if (!acl.allowed) {
    return c.json({ error: "acl_denied", message: acl.message }, 403);
  }
  if (file.is_binary === 1) {
    return c.json({ error: "bad_request", message: "In-place text edit is not supported for binary files." }, 400);
  }

  const body = await c.req.json<{
    old_text?: string;
    new_text?: string;
    replace_all?: boolean;
    start_line?: number;
    end_line?: number;
    expected_revision?: number;
    summary?: string;
    merge?: boolean;
  }>();

  // If caller edited against an older base revision, read that base revision so 3-way merge works!
  let sourceKey = file.r2_key;
  if (body.expected_revision && body.expected_revision !== file.revision) {
    const revRow = await c.env.DB.prepare(
      "SELECT r2_key FROM file_revisions WHERE document_id = ? AND revision = ?"
    )
      .bind(file.document_id, body.expected_revision)
      .first<{ r2_key: string }>();
    if (revRow) sourceKey = revRow.r2_key;
  }

  const obj = await c.env.BLOBS.get(sourceKey);
  if (!obj) return c.json({ error: "not_found", message: "Blob missing in R2." }, 404);
  const currentText = await obj.text();

  let nextText: string;

  if (body.old_text !== undefined) {
    if (body.new_text === undefined) {
      return c.json({ error: "bad_request", message: "new_text is required with old_text." }, 400);
    }
    const replaced = fuzzyReplaceText(
      currentText,
      body.old_text,
      body.new_text,
      Boolean(body.replace_all)
    );
    if (!replaced.ok) {
      return c.json({ error: "match_not_found", message: "old_text was not found in target file." }, 422);
    }
    nextText = replaced.content;
  } else if (body.start_line !== undefined && body.new_text !== undefined) {
    const lines = currentText === "" ? [] : currentText.split("\n");
    const startIdx = Math.max(0, body.start_line - 1);
    const endIdx = body.end_line !== undefined ? Math.min(lines.length, body.end_line) : startIdx + 1;
    const replacementLines = body.new_text === "" ? [] : body.new_text.split("\n");
    lines.splice(startIdx, Math.max(0, endIdx - startIdx), ...replacementLines);
    nextText = lines.join("\n");
  } else {
    return c.json(
      { error: "bad_request", message: "Provide either (old_text + new_text) or (start_line + new_text)." },
      400
    );
  }

  return performVersionedWrite({
    c,
    driveId: drive.id,
    file,
    incomingBytes: new TextEncoder().encode(nextText),
    expectedRevision: body.expected_revision,
    summary: body.summary || "edit",
    mergeEnabled: body.merge ?? true,
    approvalAction: "edit",
  });
});

// ---------------------------------------------------------------------------
// DELETE /v1/drives/:driveId/files/:docId — Soft delete with 1-hour restore window
// ---------------------------------------------------------------------------
fileRoutes.delete("/:docId", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const file = await resolveFile(c.env.DB, drive.id, c.req.param("docId")!, false);
  if (!file) return c.json({ error: "not_found", message: "File not found." }, 404);

  const perm = checkSandboxWriteAllowed(auth, drive.id, file.path);
  if (!perm.allowed) {
    return c.json({ error: perm.code, message: perm.message }, 403);
  }
  const acl = await checkFolderAcl(c.env.DB, auth, drive.id, file.path, "write");
  if (!acl.allowed) {
    return c.json({ error: "acl_denied", message: acl.message }, 403);
  }

  const gate = await checkApprovalGate(c.env.DB, auth, drive.id, file.path, "write");
  if (gate.required) {
    return stagePendingApproval({
      c,
      driveId: drive.id,
      documentId: file.document_id,
      path: file.path,
      action: "delete",
      baseRevision: file.revision,
      summary: `Delete ${file.path}`,
      policyFolderPrefix: gate.folder_prefix,
    });
  }

  const restoreSec = getRestoreWindowSeconds(c.env);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const purgeAtMs = nowMs + restoreSec * 1000;
  const purgeIso = new Date(purgeAtMs).toISOString();

  await c.env.DB.prepare(
    "UPDATE files SET deleted_at = ?, purge_after = ?, updated_at = ? WHERE document_id = ?"
  )
    .bind(nowIso, purgeIso, nowIso, file.document_id)
    .run();

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  await stub.schedulePurge({
    documentId: file.document_id,
    driveId: drive.id,
    path: file.path,
    purgeAtMs,
  });
  await stub.publishEvent({
    type: "file.deleted",
    drive_id: drive.id,
    document_id: file.document_id,
    path: file.path,
    revision: file.revision,
    actor: auth.actor,
  });

  await recordAudit(c.env.DB, auth, "file.delete", drive.id, file.document_id, {
    path: file.path,
    restore_until: purgeIso,
  });

  runInBackground(
    c,
    Promise.all([
      stub.removeHotFile(file.path),
      removeDocumentFromSearch(c.env, file.document_id),
      dispatchMatchingWebhooks(c.env.DB, drive.id, "file.deleted", file.path, {
        document_id: file.document_id,
        revision: file.revision,
        actor: auth.actor,
      }),
    ])
  );

  return c.json({
    deleted: true,
    document_id: file.document_id,
    path: file.path,
    restore_until: purgeIso,
  });
});

// ---------------------------------------------------------------------------
// POST /v1/drives/:driveId/files/:docId/restore — Restore a soft-deleted file within window
// ---------------------------------------------------------------------------
fileRoutes.post("/:docId/restore", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const file = await resolveFile(c.env.DB, drive.id, c.req.param("docId")!, true);
  if (!file) return c.json({ error: "not_found", message: "File not found." }, 404);

  const perm = checkSandboxWriteAllowed(auth, drive.id, file.path);
  if (!perm.allowed) {
    return c.json({ error: perm.code, message: perm.message }, 403);
  }
  const acl = await checkFolderAcl(c.env.DB, auth, drive.id, file.path, "write");
  if (!acl.allowed) {
    return c.json({ error: "acl_denied", message: acl.message }, 403);
  }
  if (!file.deleted_at) {
    return c.json({ file: toFileEntryDTO(file), restored: false });
  }

  // Check if another active file now occupies the same path
  const collision = await c.env.DB.prepare(
    "SELECT document_id FROM files WHERE drive_id = ? AND path = ? AND deleted_at IS NULL"
  )
    .bind(drive.id, file.path)
    .first<{ document_id: string }>();

  if (collision) {
    return c.json(
      {
        error: "path_conflict",
        message: `Cannot restore '${file.path}' because another active file already exists at that path.`,
      },
      409
    );
  }

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    "UPDATE files SET deleted_at = NULL, purge_after = NULL, updated_at = ? WHERE document_id = ?"
  )
    .bind(now, file.document_id)
    .run();

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  await stub.cancelPurge(file.document_id);
  await stub.publishEvent({
    type: "file.restored",
    drive_id: drive.id,
    document_id: file.document_id,
    path: file.path,
    revision: file.revision,
    actor: auth.actor,
  });

  const restored = await c.env.DB.prepare("SELECT * FROM files WHERE document_id = ?")
    .bind(file.document_id)
    .first<FileRecord>();

  return c.json({ file: toFileEntryDTO(restored!), restored: true });
});

// ---------------------------------------------------------------------------
// GET /v1/drives/:driveId/files/:docId/revisions — Revision history
// ---------------------------------------------------------------------------
fileRoutes.get("/:docId/revisions", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const file = await resolveFile(c.env.DB, drive.id, c.req.param("docId")!, true);
  if (!file) return c.json({ error: "not_found", message: "File not found." }, 404);
  if (!checkPathScope(auth, file.path)) {
    return c.json({ error: "scope_denied", message: "Path is outside sandbox folder scope." }, 403);
  }
  const acl = await checkFolderAcl(c.env.DB, auth, drive.id, file.path, "read");
  if (!acl.allowed) {
    return c.json({ error: "acl_denied", message: acl.message }, 403);
  }

  const rows = await c.env.DB.prepare(
    `SELECT id, document_id, drive_id, revision, size_bytes, sha256, actor, summary, merged_from_revision, created_at
     FROM file_revisions
     WHERE document_id = ?
     ORDER BY revision DESC`
  )
    .bind(file.document_id)
    .all<Omit<RevisionRecord, "r2_key">>();

  return c.json({
    document_id: file.document_id,
    path: file.path,
    current_revision: file.revision,
    revisions: rows.results,
  });
});
