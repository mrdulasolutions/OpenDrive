import { Hono } from "hono";
import type { BlackboardValue } from "../drive-do";
import {
  canAdmin,
  canWrite,
  checkDriveScope,
  checkPathScope,
  checkSandboxWriteAllowed,
  sha256Hex,
} from "../auth";
import { InvalidPatternError, readLineRange } from "../glob";
import {
  checkApprovalGate,
  checkFolderAcl,
  filterReadablePaths,
  enforceDriveQuota,
  getDrivePolicy,
  postWriteIndexing,
  pruneRevisions,
} from "../governance";
import { applyBudgetedText, extractOutline, fuzzyReplaceText } from "../outline";
import { scanForSecretsAndPii } from "../secrets-guard";
import { removeDocumentFromSearch } from "../semantic-search";
import {
  inferMimeAndBinary,
  normalizePath,
  splitPath,
  toFileEntryDTO,
  type AuthContext,
  type FileRecord,
} from "../types";
import { dispatchMatchingWebhooks } from "../webhooks";
import type { AppBindings, AppContext, AppVariables } from "./helpers";
import { resolveDrive } from "./helpers";

export const speedRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

function runInBackground(c: AppContext, promise: Promise<unknown>): void {
  const safe = promise.catch((err) => {
    console.error(JSON.stringify({ message: "speed_bg_error", error: String(err) }));
  });
  try {
    c.executionCtx.waitUntil(safe);
  } catch {
    // Direct test invocation
  }
}

async function resolveFileRecord(
  db: D1Database,
  driveId: string,
  docIdOrPath: string
): Promise<FileRecord | null> {
  const byId = await db
    .prepare("SELECT * FROM files WHERE drive_id = ? AND document_id = ? AND deleted_at IS NULL")
    .bind(driveId, docIdOrPath)
    .first<FileRecord>();
  if (byId) return byId;

  try {
    const norm = normalizePath(decodeURIComponent(docIdOrPath));
    return db
      .prepare(
        "SELECT * FROM files WHERE drive_id = ? AND path = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1"
      )
      .bind(driveId, norm)
      .first<FileRecord>();
  } catch {
    return null;
  }
}

async function canComment(db: D1Database, auth: AuthContext, drive: string, path: string) {
  return canWrite(auth) && checkPathScope(auth, path) && (await checkFolderAcl(db, auth, drive, path, "write")).allowed;
}

/**
 * Hydrates DO `fff_files` index from D1 if cold. Optionally warms `fff_hot_text` for up to `maxHotText` text files.
 */
async function hydrateHotIndexIfCold(
  env: Env,
  driveId: string,
  opts: { warmText?: boolean; maxHotText?: number } = {}
): Promise<void> {
  const stub = env.DRIVE_COORDINATOR.getByName(driveId);
  const stats = await stub.getHotIndexStats();

  if (stats.file_count === 0) {
    const rows = await env.DB.prepare(
      `SELECT document_id, path, revision, size_bytes, is_binary, r2_key
       FROM files
       WHERE drive_id = ? AND deleted_at IS NULL
       ORDER BY updated_at DESC
       LIMIT 500`
    )
      .bind(driveId)
      .all<{
        document_id: string;
        path: string;
        revision: number;
        size_bytes: number;
        is_binary: number;
        r2_key: string;
      }>();

    let warmedTextCount = 0;
    const maxWarm = opts.warmText ? (opts.maxHotText ?? 40) : 0;

    for (const row of rows.results) {
      let content: string | undefined;
      let outlineJson = "[]";

      if (row.is_binary === 0 && row.size_bytes <= 65_536 && warmedTextCount < maxWarm) {
        const obj = await env.BLOBS.get(row.r2_key);
        if (obj) {
          content = await obj.text();
          outlineJson = JSON.stringify(extractOutline(row.path, content).symbols);
          warmedTextCount++;
        }
      }

      await stub.indexHotFile({
        documentId: row.document_id,
        path: row.path,
        revision: row.revision,
        sizeBytes: row.size_bytes,
        content,
        isDirty: false,
        outlineJson,
      });
    }
    return;
  }

  if (opts.warmText && stats.hot_text_count === 0) {
    const maxWarm = opts.maxHotText ?? 40;
    const rows = await env.DB.prepare(
      `SELECT document_id, path, revision, size_bytes, r2_key
       FROM files
       WHERE drive_id = ? AND deleted_at IS NULL AND is_binary = 0 AND size_bytes <= 65536
       ORDER BY updated_at DESC
       LIMIT ?`
    )
      .bind(driveId, maxWarm)
      .all<{
        document_id: string;
        path: string;
        revision: number;
        size_bytes: number;
        r2_key: string;
      }>();

    for (const row of rows.results) {
      const obj = await env.BLOBS.get(row.r2_key);
      if (!obj) continue;
      const content = await obj.text();
      const outlineJson = JSON.stringify(extractOutline(row.path, content).symbols);
      await stub.indexHotFile({
        documentId: row.document_id,
        path: row.path,
        revision: row.revision,
        sizeBytes: row.size_bytes,
        content,
        isDirty: false,
        outlineJson,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// POST /v1/drives/:driveId/orient — 1-Shot Agent Orientation
// ---------------------------------------------------------------------------
speedRoutes.post("/orient", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const body = await c.req
    .json<{ query?: string; symbols?: string[]; limit?: number }>()
    .catch(() => ({} as { query?: string; symbols?: string[]; limit?: number }));

  await hydrateHotIndexIfCold(c.env, drive.id, { warmText: true, maxHotText: 30 });

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const raw = await stub.orient({
    query: body.query,
    symbols: Array.isArray(body.symbols) ? body.symbols : undefined,
    limit: body.limit,
  });

  const [hotFiles, fuzzyMatches, symbolHits, leases, presence, events] = await Promise.all([
    filterReadablePaths(c.env.DB, auth, drive.id, raw.hot_files),
    filterReadablePaths(c.env.DB, auth, drive.id, raw.fuzzy_matches),
    filterReadablePaths(c.env.DB, auth, drive.id, raw.symbol_hits),
    filterReadablePaths(c.env.DB, auth, drive.id, raw.active_leases),
    filterReadablePaths(c.env.DB, auth, drive.id, raw.live_presence),
    filterReadablePaths(c.env.DB, auth, drive.id, raw.recent_events),
  ]);

  return c.json({
    drive_id: drive.id,
    hot_files: hotFiles,
    fuzzy_matches: fuzzyMatches,
    symbol_hits: symbolHits,
    active_leases: leases,
    live_presence: presence,
    blackboard: auth.scopedFolderPrefix ? [] : raw.blackboard,
    recent_events: events,
  });
});

// ---------------------------------------------------------------------------
// POST /v1/drives/:driveId/find-files — Typo-tolerant frecency fuzzy file search
// ---------------------------------------------------------------------------
speedRoutes.post("/find-files", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const body = await c.req
    .json<{ query?: string; limit?: number }>()
    .catch(() => ({} as { query?: string; limit?: number }));

  const query = typeof body.query === "string" ? body.query : "";
  const limit = body.limit ?? 20;

  await hydrateHotIndexIfCold(c.env, drive.id, { warmText: false });

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const rawMatches = await stub.fuzzyFindFiles(query, limit);
  const files = await filterReadablePaths(c.env.DB, auth, drive.id, rawMatches);

  return c.json({
    drive_id: drive.id,
    query,
    files,
  });
});

// ---------------------------------------------------------------------------
// POST /v1/drives/:driveId/multi-grep — Multi-pattern OR search over hot DO cache
// ---------------------------------------------------------------------------
speedRoutes.post("/multi-grep", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const body = await c.req.json<{
    queries?: string[] | string;
    path_glob?: string;
    case_sensitive?: boolean;
    context_lines?: number;
    limit?: number;
    max_tokens?: number;
  }>();

  const queries = Array.isArray(body.queries)
    ? body.queries
    : typeof body.queries === "string" && body.queries.trim()
      ? [body.queries.trim()]
      : [];

  if (queries.length === 0) {
    return c.json({ error: "bad_request", message: "queries array with at least one pattern is required." }, 400);
  }

  await hydrateHotIndexIfCold(c.env, drive.id, { warmText: true, maxHotText: 40 });

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  try {
    const res = await stub.multiGrep({
      queries,
      pathGlob: body.path_glob,
      caseSensitive: body.case_sensitive,
      contextLines: body.context_lines,
      limit: body.limit,
      maxTokens: body.max_tokens,
    });

    const matches = await filterReadablePaths(c.env.DB, auth, drive.id, res.matches);
    return c.json({
      drive_id: drive.id,
      queries: res.queries,
      files_searched: res.files_searched,
      matches,
      truncated: res.truncated,
    });
  } catch (err) {
    if (err instanceof InvalidPatternError) {
      return c.json({ error: "bad_request", message: err.message }, 400);
    }
    throw err;
  }
});

// ---------------------------------------------------------------------------
// POST /v1/drives/:driveId/files/read-batch — Read up to 20 files in 1 call with token budget
// ---------------------------------------------------------------------------
speedRoutes.post("/files/read-batch", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const body = await c.req.json<{
    items?: Array<{ document_id?: string; path?: string; start_line?: number; line_count?: number }>;
    max_tokens?: number;
  }>();

  if (!Array.isArray(body.items) || body.items.length === 0) {
    return c.json({ error: "bad_request", message: "items array is required." }, 400);
  }
  if (body.items.length > 20) {
    return c.json({ error: "bad_request", message: "Maximum 20 files per read-batch call." }, 400);
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const totalBudget =
    body.max_tokens !== undefined && Number.isFinite(body.max_tokens) && body.max_tokens > 0
      ? Math.floor(body.max_tokens)
      : null;
  let remainingTokens = totalBudget;
  let budgetTruncated = false;

  const results: Array<Record<string, unknown>> = [];

  for (const item of body.items) {
    const ref = (item.document_id || item.path || "").trim();
    if (!ref) {
      results.push({ document_id: ref, error: "bad_request", message: "document_id or path is required." });
      continue;
    }

    if (remainingTokens !== null && remainingTokens <= 0) {
      budgetTruncated = true;
      results.push({
        document_id: ref,
        skipped: true,
        reason: "max_tokens budget exhausted",
      });
      continue;
    }

    const file = await resolveFileRecord(c.env.DB, drive.id, ref);
    if (!file) {
      results.push({ document_id: ref, error: "not_found", message: "File not found." });
      continue;
    }
    if (!checkPathScope(auth, file.path)) {
      results.push({ document_id: file.document_id, path: file.path, error: "scope_denied" });
      continue;
    }
    const acl = await checkFolderAcl(c.env.DB, auth, drive.id, file.path, "read");
    if (!acl.allowed) {
      results.push({ document_id: file.document_id, path: file.path, error: "acl_denied", message: acl.message });
      continue;
    }
    if (file.is_binary === 1) {
      results.push({
        document_id: file.document_id,
        path: file.path,
        revision: file.revision,
        format: file.format,
        is_binary: true,
        size_bytes: file.size_bytes,
      });
      continue;
    }

    let fullText: string | null = null;
    const hot = await stub.getHotText(file.path);
    if (hot && hot.revision === file.revision) {
      fullText = hot.content;
    } else {
      const obj = await c.env.BLOBS.get(file.r2_key);
      if (obj) {
        fullText = await obj.text();
        if (fullText.length <= 65_536) {
          const outlineJson = JSON.stringify(extractOutline(file.path, fullText).symbols);
          runInBackground(
            c,
            stub.indexHotFile({
              documentId: file.document_id,
              path: file.path,
              revision: file.revision,
              sizeBytes: file.size_bytes,
              content: fullText,
              isDirty: false,
              outlineJson,
            })
          );
        }
      }
    }

    if (fullText === null) {
      results.push({ document_id: file.document_id, path: file.path, error: "not_found", message: "Blob missing in R2." });
      continue;
    }

    const slice = readLineRange(fullText, item.start_line ?? 1, item.line_count);
    const budgeted = applyBudgetedText(slice.text, remainingTokens ?? undefined);
    if (remainingTokens !== null) {
      remainingTokens = Math.max(0, remainingTokens - budgeted.estimated_tokens);
      if (budgeted.truncated) budgetTruncated = true;
    }

    results.push({
      document_id: file.document_id,
      path: file.path,
      revision: file.revision,
      format: file.format,
      size_bytes: file.size_bytes,
      text: budgeted.text,
      start_line: slice.start_line,
      end_line: slice.end_line,
      total_lines: slice.total_lines,
      truncated: slice.truncated || budgeted.truncated,
      estimated_tokens: budgeted.estimated_tokens,
    });
  }

  return c.json({
    drive_id: drive.id,
    results,
    budget_truncated: budgetTruncated,
  });
});

// ---------------------------------------------------------------------------
// POST /v1/drives/:driveId/files/changeset — Atomic pre-flight multi-file write/edit/delete
// ---------------------------------------------------------------------------
speedRoutes.post("/files/changeset", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }

  const body = await c.req.json<{
    summary?: string;
    operations?: Array<{
      path?: string;
      action?: "write" | "edit" | "delete";
      content?: string;
      old_text?: string;
      new_text?: string;
      replace_all?: boolean;
      expected_revision?: number;
    }>;
  }>();

  if (!Array.isArray(body.operations) || body.operations.length === 0) {
    return c.json({ error: "bad_request", message: "operations array is required." }, 400);
  }
  if (body.operations.length > 20) {
    return c.json({ error: "bad_request", message: "Maximum 20 operations per changeset." }, 400);
  }

  const summary = (body.summary || "changeset").trim().slice(0, 240);
  const policy = await getDrivePolicy(c.env.DB, auth.workspaceId, drive.id);
  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);

  type PreparedOp =
    | {
        action: "write" | "edit";
        path: string;
        existing: FileRecord | null;
        bytes: Uint8Array;
        text: string;
        fuzzyMatched: boolean;
        expectedRevision?: number;
      }
    | {
        action: "delete";
        path: string;
        existing: FileRecord;
      };

  const prepared: PreparedOp[] = [];
  let netByteDelta = 0;

  // Phase 1: Atomic Pre-flight Validation (NO mutations performed if any op fails)
  for (let i = 0; i < body.operations.length; i++) {
    const op = body.operations[i];
    if (!op || !op.action || !["write", "edit", "delete"].includes(op.action)) {
      return c.json(
        { error: "bad_request", operation_index: i, message: "action must be 'write', 'edit', or 'delete'." },
        400
      );
    }

    let path: string;
    try {
      path = normalizePath(op.path || "");
    } catch (err) {
      return c.json({ error: "bad_request", operation_index: i, message: String(err) }, 400);
    }

    const perm = checkSandboxWriteAllowed(auth, drive.id, path);
    if (!perm.allowed) {
      return c.json({ error: perm.code, operation_index: i, path, message: perm.message }, 403);
    }

    const acl = await checkFolderAcl(c.env.DB, auth, drive.id, path, "write");
    if (!acl.allowed) {
      return c.json({ error: "acl_denied", operation_index: i, path, message: acl.message }, 403);
    }

    const gate = await checkApprovalGate(c.env.DB, auth, drive.id, path, "write");
    if (gate.required) {
      return c.json(
        {
          error: "approval_required",
          operation_index: i,
          path,
          message: `Path '${path}' requires admin approval under policy on '${gate.folder_prefix || "/"}'. Submit single-file writes or request approval.`,
        },
        403
      );
    }

    const existing = await c.env.DB.prepare(
      "SELECT * FROM files WHERE drive_id = ? AND path = ? AND deleted_at IS NULL"
    )
      .bind(drive.id, path)
      .first<FileRecord>();

    if (op.expected_revision !== undefined && existing && existing.revision !== op.expected_revision) {
      return c.json(
        {
          error: "stale_version",
          operation_index: i,
          path,
          expected_revision: op.expected_revision,
          current_revision: existing.revision,
          message: `Stale version on '${path}' (expected rev ${op.expected_revision}, current rev ${existing.revision}).`,
        },
        409
      );
    }

    if (op.action === "delete") {
      if (!existing) {
        return c.json(
          { error: "not_found", operation_index: i, path, message: `File '${path}' not found for delete.` },
          404
        );
      }
      netByteDelta -= existing.size_bytes;
      prepared.push({ action: "delete", path, existing });
      continue;
    }

    let nextText = "";
    let fuzzyMatched = false;

    if (op.action === "edit") {
      if (!existing) {
        return c.json(
          { error: "not_found", operation_index: i, path, message: `File '${path}' not found for edit.` },
          404
        );
      }
      if (existing.is_binary === 1) {
        return c.json(
          { error: "bad_request", operation_index: i, path, message: `Cannot text-edit binary file '${path}'.` },
          400
        );
      }
      if (op.old_text === undefined || op.new_text === undefined) {
        return c.json(
          { error: "bad_request", operation_index: i, path, message: "edit requires old_text and new_text." },
          400
        );
      }

      let currentText: string | null = null;
      const hot = await stub.getHotText(existing.path);
      if (hot && hot.revision === existing.revision) {
        currentText = hot.content;
      } else {
        const obj = await c.env.BLOBS.get(existing.r2_key);
        if (obj) currentText = await obj.text();
      }
      if (currentText === null) {
        return c.json({ error: "not_found", operation_index: i, path, message: "Blob missing in R2." }, 404);
      }

      const replaced = fuzzyReplaceText(currentText, op.old_text, op.new_text, Boolean(op.replace_all));
      if (!replaced.ok) {
        return c.json(
          {
            error: "match_not_found",
            operation_index: i,
            path,
            message: `old_text was not found in '${path}'.`,
          },
          422
        );
      }
      nextText = replaced.content;
      fuzzyMatched = replaced.fuzzyMatched;
    } else {
      nextText = op.content ?? "";
    }

    if (policy.secrets_scan_mode === "block" && !canAdmin(auth)) {
      const findings = scanForSecretsAndPii(nextText);
      if (findings.length > 0) {
        return c.json(
          {
            error: "secrets_detected",
            operation_index: i,
            path,
            message: `Potential secrets or PII detected in '${path}'. Entire changeset aborted.`,
            findings,
          },
          422
        );
      }
    }

    const bytes = new TextEncoder().encode(nextText);
    netByteDelta += bytes.byteLength - (existing?.size_bytes ?? 0);

    prepared.push({
      action: op.action,
      path,
      existing,
      bytes,
      text: nextText,
      fuzzyMatched,
      expectedRevision: op.expected_revision,
    });
  }

  if (netByteDelta > 0) {
    const quota = await enforceDriveQuota(c.env.DB, drive.id, netByteDelta, policy);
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
  }

  // Phase 2: Apply all validated operations
  const results: Array<Record<string, unknown>> = [];
  const restoreSec = Number(c.env.RESTORE_WINDOW_SECONDS || "3600") || 3600;

  for (const op of prepared) {
    if (op.action === "delete") {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const purgeAtMs = nowMs + restoreSec * 1000;
      const purgeIso = new Date(purgeAtMs).toISOString();

      await c.env.DB.prepare(
        "UPDATE files SET deleted_at = ?, purge_after = ?, updated_at = ? WHERE document_id = ?"
      )
        .bind(nowIso, purgeIso, nowIso, op.existing.document_id)
        .run();

      await stub.schedulePurge({
        documentId: op.existing.document_id,
        driveId: drive.id,
        path: op.existing.path,
        purgeAtMs,
      });
      await stub.removeHotFile(op.existing.path);
      await stub.publishEvent({
        type: "file.deleted",
        drive_id: drive.id,
        document_id: op.existing.document_id,
        path: op.existing.path,
        revision: op.existing.revision,
        actor: auth.actor,
      });

      runInBackground(
        c,
        Promise.all([
          removeDocumentFromSearch(c.env, op.existing.document_id),
          dispatchMatchingWebhooks(c.env.DB, drive.id, "file.deleted", op.existing.path, {
            document_id: op.existing.document_id,
            revision: op.existing.revision,
            actor: auth.actor,
          }),
        ])
      );

      results.push({
        action: "delete",
        path: op.existing.path,
        document_id: op.existing.document_id,
        deleted: true,
        restore_until: purgeIso,
      });
      continue;
    }

    const now = new Date().toISOString();
    const { folderId, filename } = splitPath(op.path);
    const { format, isBinary } = inferMimeAndBinary(op.path);
    const hash = await sha256Hex(op.bytes);

    const docId = op.existing
      ? op.existing.document_id
      : `doc_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

    const claim = await stub.claimRevision({
      documentId: docId,
      allowStale: true,
      knownRevision: op.existing?.revision ?? 0,
    });
    const rev = claim.nextRevision;
    const r2Key = `drives/${drive.id}/docs/${docId}/r${rev}`;

    await c.env.BLOBS.put(r2Key, op.bytes, {
      httpMetadata: { contentType: format },
      customMetadata: { document_id: docId, revision: String(rev), sha256: hash },
    });

    if (op.existing) {
      await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE files
           SET format = ?, size_bytes = ?, revision = ?, sha256 = ?, r2_key = ?, updated_at = ?
           WHERE document_id = ?`
        ).bind(format, op.bytes.byteLength, rev, hash, r2Key, now, docId),
        c.env.DB.prepare(
          `INSERT INTO file_revisions
           (id, document_id, drive_id, revision, size_bytes, sha256, r2_key, actor, summary, merged_from_revision, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
        ).bind(
          crypto.randomUUID(),
          docId,
          drive.id,
          rev,
          op.bytes.byteLength,
          hash,
          r2Key,
          auth.actor,
          summary,
          now
        ),
      ]);
    } else {
      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO files
           (document_id, drive_id, path, filename, folder_id, format, is_binary, size_bytes, revision, sha256, r2_key, external_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
        ).bind(
          docId,
          drive.id,
          op.path,
          filename,
          folderId,
          format,
          isBinary ? 1 : 0,
          op.bytes.byteLength,
          rev,
          hash,
          r2Key,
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
          op.bytes.byteLength,
          hash,
          r2Key,
          auth.actor,
          summary,
          now
        ),
      ]);
    }

    const eventType = op.existing ? "file.updated" : "file.created";
    await stub.publishEvent({
      type: eventType,
      drive_id: drive.id,
      document_id: docId,
      path: op.path,
      revision: rev,
      actor: auth.actor,
    });

    const outlineJson = JSON.stringify(extractOutline(op.path, op.text).symbols);
    await stub.indexHotFile({
      documentId: docId,
      path: op.path,
      revision: rev,
      sizeBytes: op.bytes.byteLength,
      content: op.text,
      isDirty: true,
      outlineJson,
    });

    const fileRow = await c.env.DB.prepare("SELECT * FROM files WHERE document_id = ?")
      .bind(docId)
      .first<FileRecord>();

    if (fileRow) {
      runInBackground(
        c,
        Promise.all([
          postWriteIndexing(c.env, drive.id, fileRow, op.bytes),
          pruneRevisions(c.env.DB, c.env.BLOBS, drive.id, docId, policy),
          dispatchMatchingWebhooks(c.env.DB, drive.id, eventType, op.path, {
            document_id: docId,
            revision: rev,
            actor: auth.actor,
            size_bytes: op.bytes.byteLength,
          }),
        ])
      );
    }

    results.push({
      action: op.action,
      path: op.path,
      document_id: docId,
      revision: rev,
      fuzzy_matched: op.fuzzyMatched,
      file: fileRow ? toFileEntryDTO(fileRow) : null,
    });
  }

  return c.json({
    drive_id: drive.id,
    summary,
    applied: results.length,
    results,
  });
});

// ---------------------------------------------------------------------------
// GET /v1/drives/:driveId/files/:docId/outline — Structural Outline / Schema
// ---------------------------------------------------------------------------
speedRoutes.get("/files/:docId/outline", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const file = await resolveFileRecord(c.env.DB, drive.id, c.req.param("docId")!);
  if (!file) return c.json({ error: "not_found", message: "File not found." }, 404);
  if (!checkPathScope(auth, file.path)) {
    return c.json({ error: "scope_denied", message: "Path is outside sandbox folder scope." }, 403);
  }
  const acl = await checkFolderAcl(c.env.DB, auth, drive.id, file.path, "read");
  if (!acl.allowed) {
    return c.json({ error: "acl_denied", message: acl.message }, 403);
  }
  if (file.is_binary === 1) {
    return c.json({
      document_id: file.document_id,
      path: file.path,
      revision: file.revision,
      outline: { kind: "text", symbols: [], total_lines: 0 },
      is_binary: true,
    });
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const hot = await stub.getHotText(file.path);
  let text: string;
  if (hot && hot.revision === file.revision) {
    text = hot.content;
  } else {
    const obj = await c.env.BLOBS.get(file.r2_key);
    if (!obj) return c.json({ error: "not_found", message: "Blob missing in R2." }, 404);
    text = await obj.text();
  }

  const outline = extractOutline(file.path, text);
  if (text.length <= 65_536) {
    runInBackground(
      c,
      stub.indexHotFile({
        documentId: file.document_id,
        path: file.path,
        revision: file.revision,
        sizeBytes: file.size_bytes,
        content: text,
        isDirty: false,
        outlineJson: JSON.stringify(outline.symbols),
      })
    );
  }

  return c.json({
    document_id: file.document_id,
    path: file.path,
    revision: file.revision,
    outline,
  });
});

// ---------------------------------------------------------------------------
// GET & POST /v1/drives/:driveId/presence — Live Multiplayer Presence
// ---------------------------------------------------------------------------
speedRoutes.get("/presence", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const presence = await filterReadablePaths(c.env.DB, auth, drive.id, await stub.listPresence());
  return c.json({ drive_id: drive.id, presence });
});

speedRoutes.post("/presence", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const body = await c.req
    .json<{ path?: string; line?: number; status?: string; intent?: string }>()
    .catch(() => ({} as { path?: string; line?: number; status?: string; intent?: string }));

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  let path = "";
  try { path = body.path ? normalizePath(body.path) : ""; }
  catch { return c.json({ error: "bad_request" }, 400); }
  if (!checkPathScope(auth, path) || !(await checkFolderAcl(c.env.DB, auth, drive.id, path, "read")).allowed) {
    return c.json({ error: "scope_denied" }, 403);
  }
  const entries = await stub.updatePresence({
    actor: auth.actor,
    path,
    line: body.line ?? 1,
    status: body.status ?? "active",
    intent: body.intent ?? "",
  });
  const presence = await filterReadablePaths(c.env.DB, auth, drive.id, entries);

  return c.json({ drive_id: drive.id, presence });
});

// ---------------------------------------------------------------------------
// Comments: GET/POST /comments, POST /comments/:threadId/reply, PATCH /comments/:threadId
// ---------------------------------------------------------------------------
speedRoutes.get("/comments", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const rawPath = c.req.query("path");
  let filterPath: string | undefined;
  if (rawPath) {
    try {
      filterPath = normalizePath(rawPath);
    } catch {
      filterPath = rawPath;
    }
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const threads = await stub.listComments(filterPath);
  const filtered = await filterReadablePaths(c.env.DB, auth, drive.id, threads);

  return c.json({ drive_id: drive.id, threads: filtered });
});

speedRoutes.post("/comments", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const body = await c.req.json<{
    path?: string;
    start_line?: number;
    end_line?: number;
    body?: string;
    mentions?: string[];
    suggested_diff?: string;
  }>();

  if (!body.path || !body.body?.trim()) {
    return c.json({ error: "bad_request", message: "path and body are required." }, 400);
  }

  let path: string;
  try {
    path = normalizePath(body.path);
  } catch (err) {
    return c.json({ error: "bad_request", message: String(err) }, 400);
  }
  if (!checkPathScope(auth, path)) {
    return c.json({ error: "scope_denied", message: "Path is outside sandbox scope." }, 403);
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  if (!(await canComment(c.env.DB, auth, drive.id, path))) return c.json({ error: "forbidden" }, 403);
  const thread = await stub.createCommentThread({
    driveId: drive.id,
    path,
    startLine: body.start_line ?? 1,
    endLine: body.end_line ?? body.start_line ?? 1,
    actor: auth.actor,
    body: body.body.trim().slice(0, 4000),
    mentions: Array.isArray(body.mentions) ? body.mentions : undefined,
    suggestedDiff: body.suggested_diff ?? null,
  });

  return c.json({ thread }, 201);
});

speedRoutes.post("/comments/:threadId/reply", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const threadId = c.req.param("threadId");
  const body = await c.req.json<{
    body?: string;
    suggested_diff?: string;
    status?: "open" | "resolved";
  }>();

  if (!body.body?.trim()) {
    return c.json({ error: "bad_request", message: "Reply body is required." }, 400);
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const threadPath = await stub.commentPath(threadId);
  if (!threadPath || !(await canComment(c.env.DB, auth, drive.id, threadPath))) {
    return c.json({ error: "forbidden", message: "You can't change this thread." }, 403);
  }
  const thread = await stub.replyCommentThread({
    threadId,
    actor: auth.actor,
    body: body.body.trim().slice(0, 4000),
    suggestedDiff: body.suggested_diff,
    status: body.status === "open" || body.status === "resolved" ? body.status : undefined,
  });

  if (!thread) {
    return c.json({ error: "not_found", message: "Comment thread not found." }, 404);
  }

  return c.json({ thread });
});

speedRoutes.patch("/comments/:threadId", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const threadId = c.req.param("threadId");
  const body = await c.req.json<{ status?: "open" | "resolved" }>();
  if (body.status !== "open" && body.status !== "resolved") {
    return c.json({ error: "bad_request", message: "status must be 'open' or 'resolved'." }, 400);
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const threadPath = await stub.commentPath(threadId);
  if (!threadPath || !(await canComment(c.env.DB, auth, drive.id, threadPath))) {
    return c.json({ error: "forbidden", message: "You can't change this thread." }, 403);
  }
  const thread = await stub.resolveCommentThread(threadId, body.status);
  if (!thread) {
    return c.json({ error: "not_found", message: "Comment thread not found." }, 404);
  }

  return c.json({ thread });
});

// ---------------------------------------------------------------------------
// Shared Swarm Blackboard: GET /blackboard, PUT/DELETE /blackboard/:key
// ---------------------------------------------------------------------------
speedRoutes.get("/blackboard", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  if (auth.scopedFolderPrefix) return c.json({ error: "scope_denied", message: "The blackboard is shared across the drive." }, 403);
  const entries = await stub.listBlackboard();
  return c.json({ drive_id: drive.id, entries });
});

speedRoutes.put("/blackboard/:key", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }

  const key = decodeURIComponent(c.req.param("key") || "").trim();
  if (!key) {
    return c.json({ error: "bad_request", message: "Blackboard key is required." }, 400);
  }

  const body = await c.req.json<{ category?: string; value?: BlackboardValue }>();
  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  if (auth.scopedFolderPrefix) return c.json({ error: "scope_denied", message: "The blackboard is shared across the drive." }, 403);
  const entry = await stub.setBlackboardEntry({
    key,
    category: body.category,
    value: body.value ?? null,
    actor: auth.actor,
  });

  return c.json({ entry });
});

speedRoutes.delete("/blackboard/:key", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }

  const key = decodeURIComponent(c.req.param("key") || "").trim();
  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  if (auth.scopedFolderPrefix) return c.json({ error: "scope_denied", message: "The blackboard is shared across the drive." }, 403);
  const res = await stub.deleteBlackboardEntry(key);
  return c.json({ deleted: res.deleted, key });
});
