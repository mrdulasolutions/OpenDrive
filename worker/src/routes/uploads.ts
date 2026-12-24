import { Hono } from "hono";
import { canWrite, checkDriveScope, checkSandboxWriteAllowed } from "../auth";
import {
  checkFolderAcl,
  enforceDriveQuota,
  getDrivePolicy,
  postWriteIndexing,
  pruneRevisions,
} from "../governance";
import {
  inferMimeAndBinary,
  normalizePath,
  splitPath,
  toFileEntryDTO,
  type FileRecord,
} from "../types";
import { dispatchMatchingWebhooks } from "../webhooks";
import type { AppBindings, AppContext, AppVariables } from "./helpers";
import { resolveDrive } from "./helpers";

export const uploadRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

const DEFAULT_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MiB per part (well under Workers 100 MB request cap)
const MAX_MULTIPART_INDEX_BYTES = 5 * 1024 * 1024; // Avoid buffering huge binaries in Worker memory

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

function isValidUploadR2Key(driveId: string, r2Key: string): boolean {
  const prefix = `drives/${driveId}/uploads/`;
  if (!r2Key.startsWith(prefix)) return false;
  const rest = r2Key.slice(prefix.length);
  return /^doc_[a-f0-9]+\/[a-f0-9]+$/.test(rest);
}

/**
 * POST /v1/drives/:driveId/uploads/init
 * Starts a native R2 multipart upload for streaming multi-GB files without Worker memory buffering.
 */
uploadRoutes.post("/init", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const body = await c.req.json<{
    path?: string;
    content_type?: string;
    expected_revision?: number;
  }>();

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

  const existing = await c.env.DB.prepare(
    "SELECT document_id, revision FROM files WHERE drive_id = ? AND path = ? AND deleted_at IS NULL"
  )
    .bind(drive.id, path)
    .first<{ document_id: string; revision: number }>();

  if (
    existing &&
    body.expected_revision !== undefined &&
    body.expected_revision !== existing.revision
  ) {
    return c.json(
      {
        error: "stale_version",
        message: `Expected revision ${body.expected_revision}, but current revision is ${existing.revision}.`,
        current_revision: existing.revision,
      },
      409
    );
  }

  const docId = existing?.document_id || `doc_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const { format, isBinary } = inferMimeAndBinary(path, body.content_type);
  const uploadToken = crypto.randomUUID().replace(/-/g, "");
  const r2Key = `drives/${drive.id}/uploads/${docId}/${uploadToken}`;

  const mpu = await c.env.BLOBS.createMultipartUpload(r2Key, {
    httpMetadata: { contentType: format },
    customMetadata: { document_id: docId, path },
  });

  return c.json(
    {
      upload_id: mpu.uploadId,
      r2_key: mpu.key,
      document_id: docId,
      path,
      format,
      is_binary: isBinary,
      chunk_size_bytes: DEFAULT_CHUNK_BYTES,
      max_parts: 10000,
    },
    201
  );
});

/**
 * PUT /v1/drives/:driveId/uploads/:uploadId/parts/:partNumber?key=<r2_key>
 * Streams a single part directly from c.req.raw.body into R2 without buffering in Worker memory.
 */
uploadRoutes.put("/:uploadId/parts/:partNumber", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token is not authorized for this drive." }, 403);
  }

  const uploadId = c.req.param("uploadId")!;
  const partNumber = Number(c.req.param("partNumber"));
  const r2Key = c.req.query("key") || "";

  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    return c.json({ error: "bad_request", message: "partNumber must be an integer between 1 and 10000." }, 400);
  }
  if (!isValidUploadR2Key(drive.id, r2Key)) {
    return c.json({ error: "forbidden", message: "Invalid upload key for this drive." }, 403);
  }
  if (!c.req.raw.body) {
    return c.json({ error: "bad_request", message: "Empty part body." }, 400);
  }

  const mpu = c.env.BLOBS.resumeMultipartUpload(r2Key, uploadId);
  const uploaded = await mpu.uploadPart(partNumber, c.req.raw.body);

  return c.json({
    part_number: uploaded.partNumber,
    etag: uploaded.etag,
  });
});

/**
 * POST /v1/drives/:driveId/uploads/:uploadId/complete
 * Finalizes the R2 multipart object, claims a DriveCoordinator revision, and commits D1 metadata.
 */
uploadRoutes.post("/:uploadId/complete", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const uploadId = c.req.param("uploadId")!;
  const body = await c.req.json<{
    r2_key?: string;
    path?: string;
    document_id?: string;
    format?: string;
    parts?: Array<{ partNumber: number; etag: string }>;
    expected_revision?: number;
    summary?: string;
    sha256?: string;
  }>();

  const r2Key = body.r2_key || "";
  if (!isValidUploadR2Key(drive.id, r2Key)) {
    return c.json({ error: "forbidden", message: "Invalid upload key for this drive." }, 403);
  }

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

  const parts = (body.parts || [])
    .slice()
    .sort((a, b) => a.partNumber - b.partNumber)
    .map((p) => ({ partNumber: p.partNumber, etag: p.etag }));
  if (parts.length === 0) {
    return c.json({ error: "bad_request", message: "At least one uploaded part is required." }, 400);
  }

  const mpu = c.env.BLOBS.resumeMultipartUpload(r2Key, uploadId);
  const completedObj = await mpu.complete(parts);

  const existing = await c.env.DB.prepare(
    "SELECT * FROM files WHERE drive_id = ? AND path = ? AND deleted_at IS NULL"
  )
    .bind(drive.id, path)
    .first<FileRecord>();

  const policy = await getDrivePolicy(c.env.DB, auth.workspaceId, drive.id);
  const quota = await enforceDriveQuota(
    c.env.DB,
    drive.id,
    completedObj.size,
    policy,
    existing?.size_bytes ?? 0
  );
  if (!quota.ok) {
    await c.env.BLOBS.delete(r2Key);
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

  const docId =
    existing?.document_id ||
    body.document_id ||
    `doc_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
  const claim = await stub.claimRevision({
    documentId: docId,
    expectedRevision: existing ? body.expected_revision : undefined,
    knownRevision: existing?.revision,
  });

  if (!claim.ok) {
    // Clean up aborted object if optimistic lock failed
    await c.env.BLOBS.delete(r2Key);
    return c.json(
      {
        error: "stale_version",
        message: `File '${path}' was modified concurrently (expected r${body.expected_revision}, current r${claim.currentRevision}).`,
        current_revision: claim.currentRevision,
      },
      409
    );
  }

  const { folderId, filename } = splitPath(path);
  const { format, isBinary } = inferMimeAndBinary(path, body.format);
  const now = new Date().toISOString();
  const sha = body.sha256 || completedObj.etag.replace(/"/g, "");
  const summary = body.summary || "multipart upload";

  if (existing) {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE files
         SET format = ?, is_binary = ?, size_bytes = ?, revision = ?, sha256 = ?, r2_key = ?, updated_at = ?
         WHERE document_id = ?`
      ).bind(format, isBinary ? 1 : 0, completedObj.size, claim.nextRevision, sha, r2Key, now, docId),
      c.env.DB.prepare(
        `INSERT INTO file_revisions
         (id, document_id, drive_id, revision, size_bytes, sha256, r2_key, actor, summary, merged_from_revision, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
      ).bind(
        crypto.randomUUID(),
        docId,
        drive.id,
        claim.nextRevision,
        completedObj.size,
        sha,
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
        path,
        filename,
        folderId,
        format,
        isBinary ? 1 : 0,
        completedObj.size,
        claim.nextRevision,
        sha,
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
        claim.nextRevision,
        completedObj.size,
        sha,
        r2Key,
        auth.actor,
        summary,
        now
      ),
    ]);
  }

  await stub.publishEvent({
    type: existing ? "file.updated" : "file.created",
    drive_id: drive.id,
    document_id: docId,
    path,
    revision: claim.nextRevision,
    actor: auth.actor,
    meta: { multipart_parts: parts.length },
  });

  const saved = await c.env.DB.prepare("SELECT * FROM files WHERE document_id = ?")
    .bind(docId)
    .first<FileRecord>();

  if (saved) {
    const eventType = existing ? "file.updated" : "file.created";
    runInBackground(
      c,
      Promise.all([
        (async () => {
          if (completedObj.size <= MAX_MULTIPART_INDEX_BYTES) {
            const blobObj = await c.env.BLOBS.get(r2Key);
            if (blobObj) {
              const bytes = new Uint8Array(await blobObj.arrayBuffer());
              await postWriteIndexing(c.env, drive.id, saved, bytes);
            }
          }
        })(),
        pruneRevisions(c.env.DB, c.env.BLOBS, drive.id, docId, policy),
        dispatchMatchingWebhooks(c.env.DB, drive.id, eventType, path, {
          document_id: docId,
          revision: claim.nextRevision,
          actor: auth.actor,
          size_bytes: completedObj.size,
        }),
      ])
    );
  }

  return c.json({ file: toFileEntryDTO(saved!), merged: false }, existing ? 200 : 201);
});

/**
 * DELETE /v1/drives/:driveId/uploads/:uploadId?key=<r2_key>
 * Aborts an incomplete multipart upload and cleans up staged parts in R2.
 */
uploadRoutes.delete("/:uploadId", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token is not authorized for this drive." }, 403);
  }

  const uploadId = c.req.param("uploadId")!;
  const r2Key = c.req.query("key") || "";
  if (!isValidUploadR2Key(drive.id, r2Key)) {
    return c.json({ error: "forbidden", message: "Invalid upload key for this drive." }, 403);
  }

  const mpu = c.env.BLOBS.resumeMultipartUpload(r2Key, uploadId);
  await mpu.abort();
  return c.json({ aborted: true });
});
