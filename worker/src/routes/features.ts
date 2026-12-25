import { Hono } from "hono";
import {
  canAdmin,
  canWrite,
  checkDriveScope,
  checkSandboxWriteAllowed,
  sha256Hex,
} from "../auth";
import { compileGlob, InvalidPatternError } from "../glob";
import {
  checkFolderAcl,
  filterReadablePaths,
  getDrivePolicy,
  postWriteIndexing,
  pruneRevisions,
} from "../governance";
import { removeDocumentFromSearch } from "../semantic-search";
import {
  inferMimeAndBinary,
  normalizeFolderPrefix,
  normalizePath,
  splitPath,
  toFileEntryDTO,
  type FileRecord,
} from "../types";
import {
  deliverWebhook,
  dispatchMatchingWebhooks,
  validateWebhookUrl,
  type WebhookRow,
} from "../webhooks";
import type { AppBindings, AppContext, AppVariables } from "./helpers";
import { recordAudit, resolveDrive } from "./helpers";

export const featureRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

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

function maskWebhook(row: WebhookRow, includeSecret = false) {
  let events: string[] = [];
  try {
    events = JSON.parse(row.events_json) as string[];
  } catch {
    events = [];
  }
  const preview =
    row.secret.length > 14
      ? `${row.secret.slice(0, 10)}••••${row.secret.slice(-4)}`
      : "••••••••";
  return {
    id: row.id,
    drive_id: row.drive_id,
    name: row.name,
    url: row.url,
    path_glob: row.path_glob,
    events,
    enabled: row.enabled === 1,
    secret_preview: preview,
    ...(includeSecret ? { secret: row.secret } : {}),
    last_status: row.last_status,
    last_error: row.last_error,
    last_fired_at: row.last_fired_at,
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

function csvEscape(val: unknown): string {
  const str = val === null || val === undefined ? "" : String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

// ===========================================================================
// 1. DRIVE SNAPSHOTS
// ===========================================================================

featureRoutes.get("/drives/:driveId/snapshots", async (c) => {
  const auth = c.get("auth");
  if (auth.scopedFolderPrefix) return c.json({ error: "forbidden" }, 403);
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const rows = await c.env.DB.prepare(
    `SELECT id, workspace_id, drive_id, name, description, file_count, total_bytes, created_by, created_at
     FROM drive_snapshots
     WHERE drive_id = ?
     ORDER BY created_at DESC`
  )
    .bind(drive.id)
    .all();

  return c.json({ snapshots: rows.results });
});

featureRoutes.post("/drives/:driveId/snapshots", async (c) => {
  const auth = c.get("auth");
  if (auth.scopedFolderPrefix) return c.json({ error: "forbidden" }, 403);
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const body = await c.req.json<{ name?: string; description?: string }>();
  const name = (body.name || "").trim().slice(0, 120);
  if (!name) {
    return c.json({ error: "bad_request", message: "Snapshot name is required." }, 400);
  }
  const description = (body.description || "").trim().slice(0, 500);

  const filesRes = await c.env.DB.prepare(
    "SELECT * FROM files WHERE drive_id = ? AND deleted_at IS NULL ORDER BY path ASC"
  )
    .bind(drive.id)
    .all<FileRecord>();

  const files = filesRes.results;
  const totalBytes = files.reduce((acc, f) => acc + f.size_bytes, 0);
  const snapId = `snap_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO drive_snapshots
     (id, workspace_id, drive_id, name, description, file_count, total_bytes, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(snapId, auth.workspaceId, drive.id, name, description, files.length, totalBytes, auth.actor, now)
    .run();

  if (files.length > 0) {
    const itemStmts = files.map((f) =>
      c.env.DB.prepare(
        `INSERT INTO drive_snapshot_items
         (snapshot_id, document_id, path, filename, folder_id, format, is_binary, size_bytes, revision, sha256, r2_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        snapId,
        f.document_id,
        f.path,
        f.filename,
        f.folder_id,
        f.format,
        f.is_binary,
        f.size_bytes,
        f.revision,
        f.sha256,
        f.r2_key
      )
    );
    for (let i = 0; i < itemStmts.length; i += 25) {
      await c.env.DB.batch(itemStmts.slice(i, i + 25));
    }
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  await stub.publishEvent({
    type: "snapshot.created",
    drive_id: drive.id,
    document_id: snapId,
    path: name,
    revision: 0,
    actor: auth.actor,
    meta: { file_count: files.length, total_bytes: totalBytes },
  });

  await recordAudit(c.env.DB, auth, "snapshot.create", drive.id, snapId, {
    name,
    file_count: files.length,
    total_bytes: totalBytes,
  });

  return c.json(
    {
      snapshot: {
        id: snapId,
        workspace_id: auth.workspaceId,
        drive_id: drive.id,
        name,
        description,
        file_count: files.length,
        total_bytes: totalBytes,
        created_by: auth.actor,
        created_at: now,
      },
    },
    201
  );
});

featureRoutes.post("/drives/:driveId/snapshots/:snapId/restore", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }
  if (auth.tokenType === "sandbox_token" && auth.scopedFolderPrefix) {
    return c.json(
      { error: "scope_denied", message: "Folder-scoped sandbox tokens cannot restore full drive snapshots." },
      403
    );
  }

  const snapId = c.req.param("snapId")!;
  const snap = await c.env.DB.prepare(
    "SELECT id, name FROM drive_snapshots WHERE id = ? AND drive_id = ?"
  )
    .bind(snapId, drive.id)
    .first<{ id: string; name: string }>();

  if (!snap) {
    return c.json({ error: "not_found", message: "Snapshot not found." }, 404);
  }

  const snapItemsRes = await c.env.DB.prepare(
    "SELECT * FROM drive_snapshot_items WHERE snapshot_id = ?"
  )
    .bind(snap.id)
    .all<{
      snapshot_id: string;
      document_id: string;
      path: string;
      filename: string;
      folder_id: string;
      format: string;
      is_binary: number;
      size_bytes: number;
      revision: number;
      sha256: string;
      r2_key: string;
    }>();

  const currentFilesRes = await c.env.DB.prepare(
    "SELECT document_id, path, revision, deleted_at FROM files WHERE drive_id = ?"
  )
    .bind(drive.id)
    .all<{ document_id: string; path: string; revision: number; deleted_at: string | null }>();

  const snapItems = snapItemsRes.results;
  const snapDocIds = new Set(snapItems.map((i) => i.document_id));
  const currentById = new Map(currentFilesRes.results.map((f) => [f.document_id, f]));

  const restoreSec = Number(c.env.RESTORE_WINDOW_SECONDS || "3600") || 3600;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const purgeAtMs = nowMs + restoreSec * 1000;
  const purgeIso = new Date(purgeAtMs).toISOString();
  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);

  // 1) Soft-delete active files created after the snapshot (not in snapDocIds)
  let filesTrashed = 0;
  for (const cur of currentFilesRes.results) {
    if (!cur.deleted_at && !snapDocIds.has(cur.document_id)) {
      await c.env.DB.prepare(
        "UPDATE files SET deleted_at = ?, purge_after = ?, updated_at = ? WHERE document_id = ?"
      )
        .bind(nowIso, purgeIso, nowIso, cur.document_id)
        .run();
      await stub.schedulePurge({
        documentId: cur.document_id,
        driveId: drive.id,
        path: cur.path,
        purgeAtMs,
      });
      filesTrashed++;
    }
  }

  // 2) Restore or revive every snapshot file to its exact revision & r2_key
  let filesRestored = 0;
  for (const item of snapItems) {
    const existing = currentById.get(item.document_id);
    if (existing) {
      await c.env.DB.prepare(
        `UPDATE files
         SET path = ?, filename = ?, folder_id = ?, format = ?, is_binary = ?,
             size_bytes = ?, revision = ?, sha256 = ?, r2_key = ?,
             deleted_at = NULL, purge_after = NULL, updated_at = ?
         WHERE document_id = ?`
      )
        .bind(
          item.path,
          item.filename,
          item.folder_id,
          item.format,
          item.is_binary,
          item.size_bytes,
          item.revision,
          item.sha256,
          item.r2_key,
          nowIso,
          item.document_id
        )
        .run();
    } else {
      await c.env.DB.prepare(
        `INSERT INTO files
         (document_id, drive_id, path, filename, folder_id, format, is_binary, size_bytes, revision, sha256, r2_key, external_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
      )
        .bind(
          item.document_id,
          drive.id,
          item.path,
          item.filename,
          item.folder_id,
          item.format,
          item.is_binary,
          item.size_bytes,
          item.revision,
          item.sha256,
          item.r2_key,
          nowIso,
          nowIso
        )
        .run();
    }

    // Ensure revision record exists for the restored pointer
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO file_revisions
       (id, document_id, drive_id, revision, size_bytes, sha256, r2_key, actor, summary, merged_from_revision, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    )
      .bind(
        crypto.randomUUID(),
        item.document_id,
        drive.id,
        item.revision,
        item.size_bytes,
        item.sha256,
        item.r2_key,
        auth.actor,
        `restored from snapshot ${snap.name}`,
        nowIso
      )
      .run();

    await stub.cancelPurge(item.document_id);
    await stub.syncRevision({ documentId: item.document_id, revision: item.revision });
    filesRestored++;
  }

  await stub.publishEvent({
    type: "snapshot.restored",
    drive_id: drive.id,
    document_id: snap.id,
    path: snap.name,
    revision: 0,
    actor: auth.actor,
    meta: { files_restored: filesRestored, files_trashed: filesTrashed },
  });

  await recordAudit(c.env.DB, auth, "snapshot.restore", drive.id, snap.id, {
    name: snap.name,
    files_restored: filesRestored,
    files_trashed: filesTrashed,
  });

  return c.json({
    restored: true,
    snapshot_id: snap.id,
    files_restored: filesRestored,
    files_trashed: filesTrashed,
  });
});

featureRoutes.delete("/drives/:driveId/snapshots/:snapId", async (c) => {
  const auth = c.get("auth");
  if (auth.scopedFolderPrefix) return c.json({ error: "forbidden" }, 403);
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const snapId = c.req.param("snapId")!;
  const existing = await c.env.DB.prepare(
    "SELECT id, name FROM drive_snapshots WHERE id = ? AND drive_id = ?"
  )
    .bind(snapId, drive.id)
    .first<{ id: string; name: string }>();

  if (!existing) {
    return c.json({ error: "not_found", message: "Snapshot not found." }, 404);
  }

  await c.env.DB.prepare("DELETE FROM drive_snapshots WHERE id = ? AND drive_id = ?")
    .bind(snapId, drive.id)
    .run();

  await recordAudit(c.env.DB, auth, "snapshot.delete", drive.id, snapId, { name: existing.name });
  return c.json({ deleted: true, id: snapId });
});

// ===========================================================================
// 2. ADVISORY FILE LEASES / PRESENCE
// ===========================================================================

featureRoutes.get("/drives/:driveId/leases", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const leases = await filterReadablePaths(c.env.DB, auth, drive.id, await stub.listLeases());
  return c.json({ leases });
});

featureRoutes.post("/drives/:driveId/leases", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const body = await c.req.json<{ path?: string; intent?: string; ttl_seconds?: number }>();
  let path: string;
  try {
    path = normalizePath(body.path || "");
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

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const res = await stub.acquireLease({
    driveId: drive.id,
    path,
    actor: auth.actor,
    intent: body.intent,
    ttlSeconds: body.ttl_seconds,
  });

  if (!res.ok) {
    return c.json({ error: "lease_held", holder: res.holder }, 409);
  }
  return c.json({ lease: res.lease });
});

featureRoutes.delete("/drives/:driveId/leases", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const rawPath = c.req.query("path") || "";
  let path: string;
  try {
    path = normalizePath(rawPath);
  } catch (err) {
    return c.json({ error: "bad_request", message: String(err) }, 400);
  }

  const permission = checkSandboxWriteAllowed(auth, drive.id, path);
  if (!permission.allowed || !(await checkFolderAcl(c.env.DB, auth, drive.id, path, "write")).allowed) {
    return c.json({ error: "forbidden" }, 403);
  }
  const forceRequested = c.req.query("force") === "1" || c.req.query("force") === "true";
  if (forceRequested && !canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can force-release another actor's lease." }, 403);
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const res = await stub.releaseLease({
    driveId: drive.id,
    path,
    actor: auth.actor,
    force: forceRequested,
  });
  return c.json({ released: res.released, path });
});

// ===========================================================================
// 3. FOLDER WEBHOOKS / AGENT TRIGGERS
// ===========================================================================

featureRoutes.get("/drives/:driveId/webhooks", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") return c.json({ error: "forbidden" }, 403);
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const rows = await c.env.DB.prepare(
    "SELECT * FROM drive_webhooks WHERE drive_id = ? ORDER BY created_at DESC"
  )
    .bind(drive.id)
    .all<WebhookRow>();

  return c.json({ webhooks: rows.results.map((r) => maskWebhook(r, false)) });
});

featureRoutes.post("/drives/:driveId/webhooks", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key" || !canWrite(auth)) {
    return c.json({ error: "forbidden", message: "API key with write access is required to manage webhooks." }, 403);
  }
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const body = await c.req.json<{
    name?: string;
    url?: string;
    path_glob?: string;
    events?: string[];
  }>();

  const name = (body.name || "").trim().slice(0, 120);
  if (!name) {
    return c.json({ error: "bad_request", message: "Webhook name is required." }, 400);
  }

  const validatedUrl = validateWebhookUrl(body.url || "");
  if (!validatedUrl) {
    return c.json(
      { error: "bad_request", message: "Webhook URL must be a valid public https:// URL." },
      400
    );
  }

  const pathGlob = (body.path_glob || "**/*").trim() || "**/*";
  try {
    compileGlob(pathGlob);
  } catch (err) {
    const msg = err instanceof InvalidPatternError ? err.message : "Invalid path_glob pattern.";
    return c.json({ error: "bad_request", message: msg }, 400);
  }

  const allowedEvents =
    Array.isArray(body.events) && body.events.length > 0
      ? body.events.map((e) => String(e).trim()).filter(Boolean)
      : ["file.created", "file.updated", "file.deleted"];

  const rawSecret = new Uint8Array(24);
  crypto.getRandomValues(rawSecret);
  const secret =
    "whsec_" +
    Array.from(rawSecret)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

  const hookId = `whk_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO drive_webhooks
     (id, workspace_id, drive_id, name, url, path_glob, events_json, secret, enabled, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
  )
    .bind(
      hookId,
      auth.workspaceId,
      drive.id,
      name,
      validatedUrl,
      pathGlob,
      JSON.stringify(allowedEvents),
      secret,
      auth.actor,
      now
    )
    .run();

  const saved = await c.env.DB.prepare("SELECT * FROM drive_webhooks WHERE id = ?")
    .bind(hookId)
    .first<WebhookRow>();

  await recordAudit(c.env.DB, auth, "webhook.create", drive.id, hookId, {
    name,
    url: validatedUrl,
    path_glob: pathGlob,
  });

  return c.json({ webhook: maskWebhook(saved!, true) }, 201);
});

featureRoutes.patch("/drives/:driveId/webhooks/:hookId", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key" || !canWrite(auth)) {
    return c.json({ error: "forbidden", message: "API key with write access is required to manage webhooks." }, 403);
  }
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const hookId = c.req.param("hookId")!;
  const existing = await c.env.DB.prepare(
    "SELECT * FROM drive_webhooks WHERE id = ? AND drive_id = ?"
  )
    .bind(hookId, drive.id)
    .first<WebhookRow>();
  if (!existing) return c.json({ error: "not_found", message: "Webhook not found." }, 404);

  const body = await c.req.json<{
    enabled?: boolean;
    path_glob?: string;
    name?: string;
    events?: string[];
  }>();

  const nextName = body.name !== undefined ? body.name.trim().slice(0, 120) : existing.name;
  if (!nextName) return c.json({ error: "bad_request", message: "Webhook name cannot be empty." }, 400);

  const nextGlob = body.path_glob !== undefined ? body.path_glob.trim() || "**/*" : existing.path_glob;
  try {
    compileGlob(nextGlob);
  } catch (err) {
    const msg = err instanceof InvalidPatternError ? err.message : "Invalid path_glob pattern.";
    return c.json({ error: "bad_request", message: msg }, 400);
  }

  const nextEventsJson =
    body.events !== undefined
      ? JSON.stringify(body.events.map((e) => String(e).trim()).filter(Boolean))
      : existing.events_json;
  const nextEnabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled;

  await c.env.DB.prepare(
    `UPDATE drive_webhooks
     SET name = ?, path_glob = ?, events_json = ?, enabled = ?
     WHERE id = ? AND drive_id = ?`
  )
    .bind(nextName, nextGlob, nextEventsJson, nextEnabled, hookId, drive.id)
    .run();

  const updated = await c.env.DB.prepare("SELECT * FROM drive_webhooks WHERE id = ?")
    .bind(hookId)
    .first<WebhookRow>();

  return c.json({ webhook: maskWebhook(updated!, false) });
});

featureRoutes.delete("/drives/:driveId/webhooks/:hookId", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key" || !canWrite(auth)) {
    return c.json({ error: "forbidden", message: "API key with write access is required to manage webhooks." }, 403);
  }
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const hookId = c.req.param("hookId")!;
  const existing = await c.env.DB.prepare(
    "SELECT id FROM drive_webhooks WHERE id = ? AND drive_id = ?"
  )
    .bind(hookId, drive.id)
    .first<{ id: string }>();
  if (!existing) return c.json({ error: "not_found", message: "Webhook not found." }, 404);

  await c.env.DB.prepare("DELETE FROM drive_webhooks WHERE id = ? AND drive_id = ?")
    .bind(hookId, drive.id)
    .run();

  await recordAudit(c.env.DB, auth, "webhook.delete", drive.id, hookId);
  return c.json({ deleted: true, id: hookId });
});

featureRoutes.post("/drives/:driveId/webhooks/:hookId/test", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key" || !canWrite(auth)) {
    return c.json({ error: "forbidden", message: "API key with write access is required to test webhooks." }, 403);
  }
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const hookId = c.req.param("hookId")!;
  const hook = await c.env.DB.prepare(
    "SELECT * FROM drive_webhooks WHERE id = ? AND drive_id = ?"
  )
    .bind(hookId, drive.id)
    .first<WebhookRow>();
  if (!hook) return c.json({ error: "not_found", message: "Webhook not found." }, 404);

  const result = await deliverWebhook(c.env.DB, hook, "webhook.test", {
    drive_id: drive.id,
    path: "test/ping.txt",
    actor: auth.actor,
    message: "Test event from OpenDrive",
  });

  return c.json({
    ok: result.ok,
    status: result.status,
    error: result.error,
  });
});

// ===========================================================================
// 4. PER-DRIVE / FOLDER ACLs
// ===========================================================================

featureRoutes.get("/drives/:driveId/acls", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") return c.json({ error: "forbidden" }, 403);
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const rows = await c.env.DB.prepare(
    `SELECT id, workspace_id, drive_id, folder_prefix, subject_type, subject_value, permission, created_by, created_at
     FROM folder_acls
     WHERE drive_id = ?
     ORDER BY folder_prefix ASC, created_at DESC`
  )
    .bind(drive.id)
    .all();

  return c.json({ acls: rows.results });
});

featureRoutes.post("/drives/:driveId/acls", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can configure folder ACLs." }, 403);
  }
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const body = await c.req.json<{
    folder_prefix?: string;
    subject_type?: "email" | "actor" | "role";
    subject_value?: string;
    permission?: "deny" | "read" | "read_write" | "admin";
  }>();

  let folderPrefix: string;
  try {
    folderPrefix = normalizeFolderPrefix(body.folder_prefix);
  } catch (err) {
    return c.json({ error: "bad_request", message: String(err) }, 400);
  }

  if (!body.subject_type || !["email", "actor", "role"].includes(body.subject_type)) {
    return c.json({ error: "bad_request", message: "subject_type must be email, actor, or role." }, 400);
  }
  const subjectValue = (body.subject_value || "").trim();
  if (!subjectValue) {
    return c.json({ error: "bad_request", message: "subject_value is required." }, 400);
  }
  if (!body.permission || !["deny", "read", "read_write", "admin"].includes(body.permission)) {
    return c.json({ error: "bad_request", message: "permission must be deny, read, read_write, or admin." }, 400);
  }

  const aclId = `acl_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO folder_acls
     (id, workspace_id, drive_id, folder_prefix, subject_type, subject_value, permission, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      aclId,
      auth.workspaceId,
      drive.id,
      folderPrefix,
      body.subject_type,
      subjectValue,
      body.permission,
      auth.actor,
      now
    )
    .run();

  await recordAudit(c.env.DB, auth, "acl.create", drive.id, aclId, {
    folder_prefix: folderPrefix,
    subject_type: body.subject_type,
    subject_value: subjectValue,
    permission: body.permission,
  });

  return c.json(
    {
      acl: {
        id: aclId,
        workspace_id: auth.workspaceId,
        drive_id: drive.id,
        folder_prefix: folderPrefix,
        subject_type: body.subject_type,
        subject_value: subjectValue,
        permission: body.permission,
        created_by: auth.actor,
        created_at: now,
      },
    },
    201
  );
});

featureRoutes.delete("/drives/:driveId/acls/:aclId", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can delete folder ACLs." }, 403);
  }
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const aclId = c.req.param("aclId")!;
  const existing = await c.env.DB.prepare("SELECT id FROM folder_acls WHERE id = ? AND drive_id = ?")
    .bind(aclId, drive.id)
    .first<{ id: string }>();
  if (!existing) return c.json({ error: "not_found", message: "ACL not found." }, 404);

  await c.env.DB.prepare("DELETE FROM folder_acls WHERE id = ? AND drive_id = ?")
    .bind(aclId, drive.id)
    .run();

  await recordAudit(c.env.DB, auth, "acl.delete", drive.id, aclId);
  return c.json({ deleted: true, id: aclId });
});

// ===========================================================================
// 5. APPROVAL POLICIES & PENDING APPROVALS
// ===========================================================================

featureRoutes.get("/drives/:driveId/approval-policies", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") return c.json({ error: "forbidden" }, 403);
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const rows = await c.env.DB.prepare(
    `SELECT id, workspace_id, drive_id, folder_prefix, require_on_write, require_on_bulk_delete, applies_to, enabled, created_by, created_at
     FROM approval_policies
     WHERE drive_id = ?
     ORDER BY created_at DESC`
  )
    .bind(drive.id)
    .all<{
      id: string;
      workspace_id: string;
      drive_id: string;
      folder_prefix: string;
      require_on_write: number;
      require_on_bulk_delete: number;
      applies_to: string;
      enabled: number;
      created_by: string;
      created_at: string;
    }>();

  return c.json({
    policies: rows.results.map((r) => ({
      ...r,
      require_on_write: r.require_on_write === 1,
      require_on_bulk_delete: r.require_on_bulk_delete === 1,
      enabled: r.enabled === 1,
    })),
  });
});

featureRoutes.post("/drives/:driveId/approval-policies", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can configure approval policies." }, 403);
  }
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const body = await c.req.json<{
    folder_prefix?: string;
    require_on_write?: boolean;
    require_on_bulk_delete?: boolean;
    applies_to?: "sandbox" | "non_admin" | "all";
  }>();

  let folderPrefix: string;
  try {
    folderPrefix = normalizeFolderPrefix(body.folder_prefix);
  } catch (err) {
    return c.json({ error: "bad_request", message: String(err) }, 400);
  }

  const appliesTo = body.applies_to ?? "sandbox";
  if (!["sandbox", "non_admin", "all"].includes(appliesTo)) {
    return c.json({ error: "bad_request", message: "applies_to must be sandbox, non_admin, or all." }, 400);
  }

  const reqWrite = body.require_on_write ?? true;
  const reqBulk = body.require_on_bulk_delete ?? true;
  const policyId = `apol_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO approval_policies
     (id, workspace_id, drive_id, folder_prefix, require_on_write, require_on_bulk_delete, applies_to, enabled, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
  )
    .bind(
      policyId,
      auth.workspaceId,
      drive.id,
      folderPrefix,
      reqWrite ? 1 : 0,
      reqBulk ? 1 : 0,
      appliesTo,
      auth.actor,
      now
    )
    .run();

  await recordAudit(c.env.DB, auth, "approval_policy.create", drive.id, policyId, {
    folder_prefix: folderPrefix,
    applies_to: appliesTo,
    require_on_write: reqWrite,
    require_on_bulk_delete: reqBulk,
  });

  return c.json(
    {
      policy: {
        id: policyId,
        workspace_id: auth.workspaceId,
        drive_id: drive.id,
        folder_prefix: folderPrefix,
        require_on_write: reqWrite,
        require_on_bulk_delete: reqBulk,
        applies_to: appliesTo,
        enabled: true,
        created_by: auth.actor,
        created_at: now,
      },
    },
    201
  );
});

featureRoutes.delete("/drives/:driveId/approval-policies/:policyId", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can delete approval policies." }, 403);
  }
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const policyId = c.req.param("policyId")!;
  const existing = await c.env.DB.prepare(
    "SELECT id FROM approval_policies WHERE id = ? AND drive_id = ?"
  )
    .bind(policyId, drive.id)
    .first<{ id: string }>();
  if (!existing) return c.json({ error: "not_found", message: "Approval policy not found." }, 404);

  await c.env.DB.prepare("DELETE FROM approval_policies WHERE id = ? AND drive_id = ?")
    .bind(policyId, drive.id)
    .run();

  await recordAudit(c.env.DB, auth, "approval_policy.delete", drive.id, policyId);
  return c.json({ deleted: true, id: policyId });
});

interface PendingApprovalRow {
  id: string;
  workspace_id: string;
  drive_id: string;
  document_id: string | null;
  path: string;
  action: "write" | "edit" | "delete" | "bulk_delete";
  actor: string;
  proposed_r2_key: string | null;
  proposed_size_bytes: number;
  base_revision: number | null;
  summary: string;
  payload_json: string;
  status: "pending" | "approved" | "rejected";
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_at: string;
}

featureRoutes.get("/approvals", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") {
    return c.json({ error: "forbidden", message: "API key access is required to view approvals." }, 403);
  }

  const status = (c.req.query("status") || "pending").trim();
  const driveParam = c.req.query("drive_id");

  const where: string[] = ["workspace_id = ?"];
  const binds: unknown[] = [auth.workspaceId];

  if (status !== "all" && ["pending", "approved", "rejected"].includes(status)) {
    where.push("status = ?");
    binds.push(status);
  }
  if (driveParam) {
    const drive = await resolveDrive(c.env.DB, auth.workspaceId, driveParam);
    if (drive) {
      where.push("drive_id = ?");
      binds.push(drive.id);
    } else {
      where.push("drive_id = ?");
      binds.push(driveParam);
    }
  }

  const rows = await c.env.DB.prepare(
    `SELECT * FROM pending_approvals
     WHERE ${where.join(" AND ")}
     ORDER BY created_at DESC
     LIMIT 100`
  )
    .bind(...binds)
    .all<PendingApprovalRow>();

  const approvals = await Promise.all(
    rows.results.map(async (row) => {
      let currentPreview: string | null = null;
      let proposedPreview: string | null = null;
      const mime = inferMimeAndBinary(row.path);

      if (!mime.isBinary && row.action !== "bulk_delete") {
        if (row.proposed_r2_key && row.proposed_size_bytes <= 65536) {
          const obj = await c.env.BLOBS.get(row.proposed_r2_key);
          if (obj) proposedPreview = await obj.text();
        }
        const currentFile = row.document_id
          ? await c.env.DB.prepare("SELECT r2_key, is_binary, size_bytes FROM files WHERE document_id = ?")
              .bind(row.document_id)
              .first<{ r2_key: string; is_binary: number; size_bytes: number }>()
          : await c.env.DB.prepare(
              "SELECT r2_key, is_binary, size_bytes FROM files WHERE drive_id = ? AND path = ? AND deleted_at IS NULL"
            )
              .bind(row.drive_id, row.path)
              .first<{ r2_key: string; is_binary: number; size_bytes: number }>();

        if (currentFile && currentFile.is_binary === 0 && currentFile.size_bytes <= 65536) {
          const curObj = await c.env.BLOBS.get(currentFile.r2_key);
          if (curObj) currentPreview = await curObj.text();
        }
      }

      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        payload = {};
      }

      return {
        id: row.id,
        drive_id: row.drive_id,
        document_id: row.document_id,
        path: row.path,
        action: row.action,
        actor: row.actor,
        proposed_size_bytes: row.proposed_size_bytes,
        base_revision: row.base_revision,
        summary: row.summary,
        payload,
        status: row.status,
        reviewed_by: row.reviewed_by,
        reviewed_at: row.reviewed_at,
        created_at: row.created_at,
        current_preview: currentPreview,
        proposed_preview: proposedPreview,
        current_text: currentPreview,
        proposed_text: proposedPreview,
      };
    })
  );

  return c.json({ approvals });
});

featureRoutes.post("/approvals/:id/approve", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can approve pending changes." }, 403);
  }

  const approvalId = c.req.param("id")!;
  const row = await c.env.DB.prepare(
    "SELECT * FROM pending_approvals WHERE id = ? AND workspace_id = ?"
  )
    .bind(approvalId, auth.workspaceId)
    .first<PendingApprovalRow>();

  if (!row) return c.json({ error: "not_found", message: "Approval request not found." }, 404);
  if (row.status !== "pending") {
    return c.json({ error: "conflict", message: `Approval is already ${row.status}.` }, 409);
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const stub = c.env.DRIVE_COORDINATOR.getByName(row.drive_id);
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  } catch {
    payload = {};
  }

  let appliedFile: FileRecord | null = null;

  if (row.action === "write" || row.action === "edit") {
    if (!row.proposed_r2_key) {
      return c.json({ error: "not_found", message: "Staged proposal blob key is missing." }, 404);
    }
    const stagedObj = await c.env.BLOBS.get(row.proposed_r2_key);
    if (!stagedObj) {
      return c.json({ error: "not_found", message: "Staged proposal blob no longer exists in R2." }, 404);
    }
    const bytes = new Uint8Array(await stagedObj.arrayBuffer());
    const declaredFormat = typeof payload.format === "string" ? payload.format : undefined;
    const externalId = typeof payload.external_id === "string" ? payload.external_id : null;

    const existing = row.document_id
      ? await c.env.DB.prepare("SELECT * FROM files WHERE document_id = ? AND deleted_at IS NULL")
          .bind(row.document_id)
          .first<FileRecord>()
      : await c.env.DB.prepare("SELECT * FROM files WHERE drive_id = ? AND path = ? AND deleted_at IS NULL")
          .bind(row.drive_id, row.path)
          .first<FileRecord>();

    const docId = existing?.document_id || `doc_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const claim = await stub.claimRevision({
      documentId: docId,
      allowStale: true,
      knownRevision: existing?.revision ?? 0,
    });
    const rev = claim.nextRevision;
    const finalR2Key = `drives/${row.drive_id}/docs/${docId}/r${rev}`;
    const hash = await sha256Hex(bytes);
    const { folderId, filename } = splitPath(row.path);
    const inferred = inferMimeAndBinary(row.path, declaredFormat);
    const format = existing && !declaredFormat ? existing.format : inferred.format;
    const isBinary = existing && !declaredFormat ? existing.is_binary === 1 : inferred.isBinary;

    await c.env.BLOBS.put(finalR2Key, bytes, {
      httpMetadata: { contentType: format },
      customMetadata: { document_id: docId, revision: String(rev), sha256: hash },
    });

    if (existing) {
      await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE files
           SET format = ?, size_bytes = ?, revision = ?, sha256 = ?, r2_key = ?, updated_at = ?
           WHERE document_id = ?`
        ).bind(format, bytes.byteLength, rev, hash, finalR2Key, nowIso, docId),
        c.env.DB.prepare(
          `INSERT INTO file_revisions
           (id, document_id, drive_id, revision, size_bytes, sha256, r2_key, actor, summary, merged_from_revision, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
        ).bind(
          crypto.randomUUID(),
          docId,
          row.drive_id,
          rev,
          bytes.byteLength,
          hash,
          finalR2Key,
          row.actor,
          `approved (${auth.actor}): ${row.summary || row.action}`,
          nowIso
        ),
      ]);
    } else {
      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO files
           (document_id, drive_id, path, filename, folder_id, format, is_binary, size_bytes, revision, sha256, r2_key, external_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          docId,
          row.drive_id,
          row.path,
          filename,
          folderId,
          format,
          isBinary ? 1 : 0,
          bytes.byteLength,
          rev,
          hash,
          finalR2Key,
          externalId,
          nowIso,
          nowIso
        ),
        c.env.DB.prepare(
          `INSERT INTO file_revisions
           (id, document_id, drive_id, revision, size_bytes, sha256, r2_key, actor, summary, merged_from_revision, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
        ).bind(
          crypto.randomUUID(),
          docId,
          row.drive_id,
          rev,
          bytes.byteLength,
          hash,
          finalR2Key,
          row.actor,
          `approved (${auth.actor}): ${row.summary || row.action}`,
          nowIso
        ),
      ]);
    }

    await c.env.BLOBS.delete(row.proposed_r2_key);

    appliedFile = await c.env.DB.prepare("SELECT * FROM files WHERE document_id = ?")
      .bind(docId)
      .first<FileRecord>();

    const eventType = existing ? "file.updated" : "file.created";
    await stub.publishEvent({
      type: eventType,
      drive_id: row.drive_id,
      document_id: docId,
      path: row.path,
      revision: rev,
      actor: row.actor,
      meta: { approved_by: auth.actor, approval_id: row.id },
    });

    const policy = await getDrivePolicy(c.env.DB, auth.workspaceId, row.drive_id);
    if (appliedFile) {
      runInBackground(
        c,
        Promise.all([
          postWriteIndexing(c.env, row.drive_id, appliedFile, bytes),
          pruneRevisions(c.env.DB, c.env.BLOBS, row.drive_id, docId, policy),
          dispatchMatchingWebhooks(c.env.DB, row.drive_id, eventType, row.path, {
            document_id: docId,
            revision: rev,
            actor: row.actor,
            approved_by: auth.actor,
          }),
        ])
      );
    }
  } else if (row.action === "delete" || row.action === "bulk_delete") {
    const restoreSec = Number(c.env.RESTORE_WINDOW_SECONDS || "3600") || 3600;
    const purgeAtMs = nowMs + restoreSec * 1000;
    const purgeIso = new Date(purgeAtMs).toISOString();

    const targetIds: string[] =
      row.action === "bulk_delete" && Array.isArray(payload.document_ids)
        ? payload.document_ids.map(String)
        : row.document_id
          ? [row.document_id]
          : [];

    for (const targetId of targetIds) {
      const target = await c.env.DB.prepare(
        "SELECT * FROM files WHERE drive_id = ? AND document_id = ? AND deleted_at IS NULL"
      )
        .bind(row.drive_id, targetId)
        .first<FileRecord>();
      if (!target) continue;

      await c.env.DB.prepare(
        "UPDATE files SET deleted_at = ?, purge_after = ?, updated_at = ? WHERE document_id = ?"
      )
        .bind(nowIso, purgeIso, nowIso, target.document_id)
        .run();

      await stub.schedulePurge({
        documentId: target.document_id,
        driveId: row.drive_id,
        path: target.path,
        purgeAtMs,
      });
      await stub.publishEvent({
        type: "file.deleted",
        drive_id: row.drive_id,
        document_id: target.document_id,
        path: target.path,
        revision: target.revision,
        actor: row.actor,
        meta: { approved_by: auth.actor, approval_id: row.id },
      });

      runInBackground(
        c,
        Promise.all([
          removeDocumentFromSearch(c.env, target.document_id),
          dispatchMatchingWebhooks(c.env.DB, row.drive_id, "file.deleted", target.path, {
            document_id: target.document_id,
            revision: target.revision,
            actor: row.actor,
            approved_by: auth.actor,
          }),
        ])
      );
    }
  }

  await c.env.DB.prepare(
    "UPDATE pending_approvals SET status = 'approved', reviewed_by = ?, reviewed_at = ? WHERE id = ?"
  )
    .bind(auth.actor, nowIso, row.id)
    .run();

  await stub.publishEvent({
    type: "approval.approved",
    drive_id: row.drive_id,
    document_id: appliedFile?.document_id || row.document_id || row.id,
    path: row.path,
    revision: appliedFile?.revision ?? row.base_revision ?? 0,
    actor: auth.actor,
    meta: { approval_id: row.id, action: row.action, requested_by: row.actor },
  });

  await recordAudit(c.env.DB, auth, "approval.approve", row.drive_id, row.id, {
    action: row.action,
    path: row.path,
    requested_by: row.actor,
  });

  return c.json({
    approved: true,
    id: row.id,
    file: appliedFile ? toFileEntryDTO(appliedFile) : undefined,
  });
});

featureRoutes.post("/approvals/:id/reject", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can reject pending changes." }, 403);
  }

  const approvalId = c.req.param("id")!;
  const row = await c.env.DB.prepare(
    "SELECT * FROM pending_approvals WHERE id = ? AND workspace_id = ?"
  )
    .bind(approvalId, auth.workspaceId)
    .first<PendingApprovalRow>();

  if (!row) return c.json({ error: "not_found", message: "Approval request not found." }, 404);
  if (row.status !== "pending") {
    return c.json({ error: "conflict", message: `Approval is already ${row.status}.` }, 409);
  }

  if (row.proposed_r2_key) {
    await c.env.BLOBS.delete(row.proposed_r2_key);
  }

  const nowIso = new Date().toISOString();
  await c.env.DB.prepare(
    "UPDATE pending_approvals SET status = 'rejected', reviewed_by = ?, reviewed_at = ? WHERE id = ?"
  )
    .bind(auth.actor, nowIso, row.id)
    .run();

  await recordAudit(c.env.DB, auth, "approval.reject", row.drive_id, row.id, {
    action: row.action,
    path: row.path,
    requested_by: row.actor,
  });

  return c.json({ rejected: true, id: row.id });
});

// ===========================================================================
// 6. DRIVE GOVERNANCE POLICY (RETENTION, QUOTAS, SECRETS GUARD)
// ===========================================================================

featureRoutes.get("/drives/:driveId/policy", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") return c.json({ error: "forbidden" }, 403);
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const [policy, usage] = await Promise.all([
    getDrivePolicy(c.env.DB, auth.workspaceId, drive.id),
    c.env.DB.prepare(
      "SELECT COALESCE(SUM(size_bytes), 0) AS used FROM files WHERE drive_id = ? AND deleted_at IS NULL"
    )
      .bind(drive.id)
      .first<{ used: number }>(),
  ]);

  return c.json({
    policy: {
      ...policy,
      used_bytes: Number(usage?.used ?? 0),
    },
  });
});

featureRoutes.put("/drives/:driveId/policy", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can update drive governance policies." }, 403);
  }
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const existing = await getDrivePolicy(c.env.DB, auth.workspaceId, drive.id);
  const body = await c.req.json<{
    max_revisions?: number;
    retention_days?: number;
    storage_quota_bytes?: number;
    secrets_scan_mode?: "off" | "warn" | "block";
  }>();

  const maxRevisions =
    body.max_revisions !== undefined ? Math.floor(Number(body.max_revisions)) : existing.max_revisions;
  const retentionDays =
    body.retention_days !== undefined ? Math.floor(Number(body.retention_days)) : existing.retention_days;
  const quotaBytes =
    body.storage_quota_bytes !== undefined
      ? Math.floor(Number(body.storage_quota_bytes))
      : existing.storage_quota_bytes;
  const secretsMode = body.secrets_scan_mode ?? existing.secrets_scan_mode;

  if (!Number.isFinite(maxRevisions) || maxRevisions < 1 || maxRevisions > 1000) {
    return c.json({ error: "bad_request", message: "max_revisions must be between 1 and 1000." }, 400);
  }
  if (!Number.isFinite(retentionDays) || retentionDays < 0 || retentionDays > 3650) {
    return c.json({ error: "bad_request", message: "retention_days must be between 0 and 3650." }, 400);
  }
  if (!Number.isFinite(quotaBytes) || quotaBytes < 0) {
    return c.json({ error: "bad_request", message: "storage_quota_bytes must be >= 0." }, 400);
  }
  if (!["off", "warn", "block"].includes(secretsMode)) {
    return c.json({ error: "bad_request", message: "secrets_scan_mode must be off, warn, or block." }, 400);
  }

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO drive_policies
     (drive_id, workspace_id, max_revisions, retention_days, storage_quota_bytes, secrets_scan_mode, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(drive_id) DO UPDATE SET
       max_revisions = excluded.max_revisions,
       retention_days = excluded.retention_days,
       storage_quota_bytes = excluded.storage_quota_bytes,
       secrets_scan_mode = excluded.secrets_scan_mode,
       updated_at = excluded.updated_at`
  )
    .bind(drive.id, auth.workspaceId, maxRevisions, retentionDays, quotaBytes, secretsMode, now)
    .run();

  await recordAudit(c.env.DB, auth, "drive_policy.update", drive.id, drive.id, {
    max_revisions: maxRevisions,
    retention_days: retentionDays,
    storage_quota_bytes: quotaBytes,
    secrets_scan_mode: secretsMode,
  });

  return c.json({
    policy: {
      drive_id: drive.id,
      max_revisions: maxRevisions,
      retention_days: retentionDays,
      storage_quota_bytes: quotaBytes,
      secrets_scan_mode: secretsMode,
    },
  });
});

// ===========================================================================
// 7. AUDIT LOG EXPLORER & EXPORT
// ===========================================================================

interface AuditRow {
  id: string;
  workspace_id: string;
  drive_id: string | null;
  actor: string;
  token_type: string;
  action: string;
  resource_id: string | null;
  details_json: string;
  created_at: string;
}

async function queryAuditLogs(
  db: D1Database,
  workspaceId: string,
  params: { actor?: string; action?: string; driveId?: string; limit: number }
): Promise<AuditRow[]> {
  const where: string[] = ["workspace_id = ?"];
  const binds: unknown[] = [workspaceId];

  if (params.actor) {
    where.push("actor = ?");
    binds.push(params.actor);
  }
  if (params.action) {
    where.push("action = ?");
    binds.push(params.action);
  }
  if (params.driveId) {
    const resolved = await resolveDrive(db, workspaceId, params.driveId);
    where.push("drive_id = ?");
    binds.push(resolved ? resolved.id : params.driveId);
  }

  binds.push(params.limit);
  const rows = await db
    .prepare(
      `SELECT id, workspace_id, drive_id, actor, token_type, action, resource_id, details_json, created_at
       FROM audit_events
       WHERE ${where.join(" AND ")}
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .bind(...binds)
    .all<AuditRow>();
  return rows.results;
}

featureRoutes.get("/audit-logs", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") {
    return c.json({ error: "forbidden", message: "Only workspace API keys or admins can read audit logs." }, 403);
  }

  const rawLimit = Number(c.req.query("limit") || "100");
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 500) : 100;

  const rows = await queryAuditLogs(c.env.DB, auth.workspaceId, {
    actor: c.req.query("actor") || undefined,
    action: c.req.query("action") || undefined,
    driveId: c.req.query("drive_id") || undefined,
    limit,
  });

  const events = rows.map((r) => {
    let details: Record<string, unknown> = {};
    try {
      details = JSON.parse(r.details_json) as Record<string, unknown>;
    } catch {
      details = {};
    }
    return {
      ...r,
      details,
    };
  });

  return c.json({ events });
});

featureRoutes.get("/audit-logs/export", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") {
    return c.json({ error: "forbidden", message: "Only workspace API keys or admins can export audit logs." }, 403);
  }

  const format = (c.req.query("format") || "json").toLowerCase();
  const rows = await queryAuditLogs(c.env.DB, auth.workspaceId, {
    actor: c.req.query("actor") || undefined,
    action: c.req.query("action") || undefined,
    driveId: c.req.query("drive_id") || undefined,
    limit: 5000,
  });

  if (format === "csv") {
    const header = "id,created_at,actor,token_type,action,drive_id,resource_id,details_json";
    const lines = rows.map((r) =>
      [
        csvEscape(r.id),
        csvEscape(r.created_at),
        csvEscape(r.actor),
        csvEscape(r.token_type),
        csvEscape(r.action),
        csvEscape(r.drive_id ?? ""),
        csvEscape(r.resource_id ?? ""),
        csvEscape(r.details_json),
      ].join(",")
    );
    const csv = [header, ...lines].join("\n");
    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="opendrive-audit-logs.csv"',
      },
    });
  }

  const jsonBody = JSON.stringify({ exported_at: new Date().toISOString(), events: rows }, null, 2);
  return new Response(jsonBody, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": 'attachment; filename="opendrive-audit-logs.json"',
    },
  });
});
