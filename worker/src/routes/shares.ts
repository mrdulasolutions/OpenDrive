import { Hono } from "hono";
import {
  canWrite,
  checkDriveScope,
  constantTimeEqualHex,
  isProtectedAgentFile,
  sha256Hex,
} from "../auth";
import {
  enforceDriveQuota,
  getDrivePolicy,
  postWriteIndexing,
  pruneRevisions,
} from "../governance";
import { applySafeBlobHeaders } from "../safe-serve";
import {
  inferMimeAndBinary,
  normalizeFolderPrefix,
  normalizePath,
  splitPath,
  toFileEntryDTO,
  type FileRecord,
} from "../types";
import { dispatchMatchingWebhooks } from "../webhooks";
import type { AppBindings, AppContext, AppVariables } from "./helpers";
import { recordAudit, resolveDrive } from "./helpers";

const MAX_DROPBOX_RENAME_ATTEMPTS = 20;

/**
 * Candidate storage path for a dropbox upload: attempt 1 is the requested path,
 * later attempts insert " (n)" before the extension ("a/report (2).pdf").
 */
export function dropboxCandidatePath(path: string, attempt: number | string): string {
  if (attempt === 1) return path;
  const slash = path.lastIndexOf("/");
  const dir = slash === -1 ? "" : path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const hasExt = dot > 0;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : "";
  return `${dir}${stem} (${attempt})${ext}`;
}

export const authedShareRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();
export const publicShareRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

interface ShareLinkRow {
  id: string;
  workspace_id: string;
  drive_id: string;
  kind: "read" | "dropbox";
  document_id: string | null;
  folder_prefix: string;
  label: string;
  token_hash: string;
  token_prefix: string;
  password_hash: string | null;
  allowed_email_domain: string;
  expires_at: string;
  max_uses: number | null;
  use_count: number;
  created_by: string;
  revoked_at: string | null;
  created_at: string;
}

function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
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

function formatShareDTO(row: ShareLinkRow) {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    drive_id: row.drive_id,
    kind: row.kind,
    document_id: row.document_id,
    folder_prefix: row.folder_prefix,
    label: row.label,
    token_prefix: row.token_prefix,
    requires_password: Boolean(row.password_hash),
    allowed_email_domain: row.allowed_email_domain,
    expires_at: row.expires_at,
    max_uses: row.max_uses,
    use_count: row.use_count,
    created_by: row.created_by,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
  };
}

async function loadActiveShare(
  db: D1Database,
  rawToken: string
): Promise<{ ok: true; share: ShareLinkRow } | { ok: false; status: 404 | 410; message: string }> {
  const cleaned = rawToken.trim();
  if (!cleaned) return { ok: false, status: 404, message: "Share link not found." };

  const hash = await sha256Hex(cleaned);
  const row = await db
    .prepare("SELECT * FROM share_links WHERE token_hash = ?")
    .bind(hash)
    .first<ShareLinkRow>();

  if (!row || !constantTimeEqualHex(row.token_hash, hash)) {
    return { ok: false, status: 404, message: "Share link not found." };
  }
  if (row.revoked_at) {
    return { ok: false, status: 410, message: "This share link has been revoked." };
  }
  if (Date.parse(row.expires_at) <= Date.now()) {
    return { ok: false, status: 410, message: "This share link has expired." };
  }
  if (row.max_uses !== null && row.use_count >= row.max_uses) {
    return { ok: false, status: 410, message: "This share link has reached its usage limit." };
  }

  return { ok: true, share: row };
}

async function verifyShareCredentials(
  share: ShareLinkRow,
  password: string | undefined,
  email: string | undefined
): Promise<{ ok: true } | { ok: false; status: 401 | 403; error: string; message: string }> {
  if (share.password_hash) {
    if (!password) {
      return {
        ok: false,
        status: 401,
        error: "password_required",
        message: "Password is required to access this share link.",
      };
    }
    const providedHash = await sha256Hex(password);
    if (!constantTimeEqualHex(providedHash, share.password_hash)) {
      return {
        ok: false,
        status: 401,
        error: "invalid_password",
        message: "Incorrect share link password.",
      };
    }
  }

  if (share.allowed_email_domain) {
    const cleanedEmail = (email || "").trim().toLowerCase();
    const atIdx = cleanedEmail.lastIndexOf("@");
    const domain = atIdx !== -1 ? cleanedEmail.slice(atIdx + 1) : "";
    if (!domain || domain !== share.allowed_email_domain.toLowerCase()) {
      return {
        ok: false,
        status: 403,
        error: "email_domain_denied",
        message: `Access requires an email address from @${share.allowed_email_domain}.`,
      };
    }
  }

  return { ok: true };
}

// ===========================================================================
// AUTHENTICATED ROUTES (mounted at /v1)
// ===========================================================================

authedShareRoutes.get("/drives/:driveId/shares", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key" || !canWrite(auth)) return c.json({ error: "forbidden" }, 403);
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token not authorized for this drive." }, 403);
  }

  const rows = await c.env.DB.prepare(
    "SELECT * FROM share_links WHERE drive_id = ? ORDER BY created_at DESC"
  )
    .bind(drive.id)
    .all<ShareLinkRow>();

  return c.json({ shares: rows.results.map(formatShareDTO) });
});

authedShareRoutes.post("/drives/:driveId/shares", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key" || !canWrite(auth)) {
    return c.json({ error: "forbidden", message: "API key with write access is required to create share links." }, 403);
  }
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const body = await c.req.json<{
    kind?: "read" | "dropbox";
    document_id?: string;
    folder_prefix?: string;
    label?: string;
    password?: string;
    allowed_email_domain?: string;
    expires_in_hours?: number;
    max_uses?: number;
  }>();

  const kind = body.kind;
  if (kind !== "read" && kind !== "dropbox") {
    return c.json({ error: "bad_request", message: "kind must be 'read' or 'dropbox'." }, 400);
  }

  let documentId: string | null = null;
  let folderPrefix = "";

  if (body.document_id) {
    if (kind !== "read") {
      return c.json({ error: "bad_request", message: "dropbox links target a folder_prefix, not a document_id." }, 400);
    }
    const file = await c.env.DB.prepare(
      "SELECT document_id FROM files WHERE drive_id = ? AND document_id = ? AND deleted_at IS NULL"
    )
      .bind(drive.id, body.document_id)
      .first<{ document_id: string }>();
    if (!file) return c.json({ error: "not_found", message: "Target document not found." }, 404);
    documentId = file.document_id;
  } else {
    try {
      folderPrefix = normalizeFolderPrefix(body.folder_prefix);
    } catch (err) {
      return c.json({ error: "bad_request", message: String(err) }, 400);
    }
  }

  const label = (body.label || "").trim().slice(0, 120);
  const allowedEmailDomain = (body.allowed_email_domain || "")
    .trim()
    .toLowerCase()
    .replace(/^@+/, "");

  const rawHours = Number(body.expires_in_hours ?? 168);
  const hours = Number.isFinite(rawHours) ? Math.min(Math.max(rawHours, 1), 8760) : 168;
  const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();

  let maxUses: number | null = null;
  if (body.max_uses !== undefined && body.max_uses !== null) {
    const parsedMax = Math.floor(Number(body.max_uses));
    if (!Number.isFinite(parsedMax) || parsedMax < 1) {
      return c.json({ error: "bad_request", message: "max_uses must be a positive integer." }, 400);
    }
    maxUses = parsedMax;
  }

  const randomBytes = new Uint8Array(24);
  crypto.getRandomValues(randomBytes);
  const token =
    "od_shr_" +
    Array.from(randomBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  const tokenPrefix = token.slice(0, 14);
  const tokenHash = await sha256Hex(token);
  const passwordHash = body.password && body.password.trim() ? await sha256Hex(body.password) : null;

  const shareId = `shr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `INSERT INTO share_links
     (id, workspace_id, drive_id, kind, document_id, folder_prefix, label, token_hash, token_prefix, password_hash, allowed_email_domain, expires_at, max_uses, use_count, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
  )
    .bind(
      shareId,
      auth.workspaceId,
      drive.id,
      kind,
      documentId,
      folderPrefix,
      label,
      tokenHash,
      tokenPrefix,
      passwordHash,
      allowedEmailDomain,
      expiresAt,
      maxUses,
      auth.actor,
      now
    )
    .run();

  const saved = await c.env.DB.prepare("SELECT * FROM share_links WHERE id = ?")
    .bind(shareId)
    .first<ShareLinkRow>();

  await recordAudit(c.env.DB, auth, "share.create", drive.id, shareId, {
    kind,
    document_id: documentId,
    folder_prefix: folderPrefix,
    expires_at: expiresAt,
  });

  const origin = new URL(c.req.url).origin;
  return c.json(
    {
      share: formatShareDTO(saved!),
      token,
      share_url: `${origin}/?share=${token}`,
    },
    201
  );
});

authedShareRoutes.delete("/drives/:driveId/shares/:shareId", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key" || !canWrite(auth)) {
    return c.json({ error: "forbidden", message: "API key with write access is required to revoke share links." }, 403);
  }
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({ error: "not_found", message: "Drive not found." }, 404);

  const shareId = c.req.param("shareId")!;
  const existing = await c.env.DB.prepare("SELECT id FROM share_links WHERE id = ? AND drive_id = ?")
    .bind(shareId, drive.id)
    .first<{ id: string }>();
  if (!existing) return c.json({ error: "not_found", message: "Share link not found." }, 404);

  const now = new Date().toISOString();
  await c.env.DB.prepare("UPDATE share_links SET revoked_at = ? WHERE id = ? AND drive_id = ?")
    .bind(now, shareId, drive.id)
    .run();

  await recordAudit(c.env.DB, auth, "share.revoke", drive.id, shareId);
  return c.json({ revoked: true, id: shareId });
});

// ===========================================================================
// PUBLIC ROUTES (mounted at /s — NO workspace auth required)
// ===========================================================================

publicShareRoutes.get("/:token/info", async (c) => {
  const res = await loadActiveShare(c.env.DB, c.req.param("token")!);
  if (!res.ok) {
    return c.json({ error: res.status === 410 ? "share_expired" : "not_found", message: res.message }, res.status);
  }
  const share = res.share;

  const drive = await c.env.DB.prepare("SELECT name, workspace_id FROM drives WHERE id = ?")
    .bind(share.drive_id)
    .first<{ name: string; workspace_id: string }>();

  let brandName = "OpenDrive";
  if (drive) {
    const brand = await c.env.DB.prepare(
      `SELECT b.brand_name
       FROM org_branding b
       JOIN workspaces w ON w.org_id = b.org_id
       WHERE w.id = ?`
    )
      .bind(drive.workspace_id)
      .first<{ brand_name: string }>();
    if (brand?.brand_name) brandName = brand.brand_name;
  }

  let fileName: string | undefined;
  let fileSize: number | undefined;
  if (share.document_id) {
    const file = await c.env.DB.prepare(
      "SELECT filename, size_bytes FROM files WHERE document_id = ? AND deleted_at IS NULL"
    )
      .bind(share.document_id)
      .first<{ filename: string; size_bytes: number }>();
    if (file) {
      fileName = file.filename;
      fileSize = file.size_bytes;
    }
  }

  return c.json({
    kind: share.kind,
    label: share.label,
    drive_name: drive?.name || "OpenDrive",
    brand_name: brandName,
    requires_password: Boolean(share.password_hash),
    allowed_email_domain: share.allowed_email_domain,
    expires_at: share.expires_at,
    ...(fileName !== undefined ? { file_name: fileName, file_size: fileSize } : {}),
    folder_prefix: share.folder_prefix,
  });
});

publicShareRoutes.post("/:token/access", async (c) => {
  const res = await loadActiveShare(c.env.DB, c.req.param("token")!);
  if (!res.ok) {
    return c.json({ error: res.status === 410 ? "share_expired" : "not_found", message: res.message }, res.status);
  }
  const share = res.share;
  if (share.kind !== "read") {
    return c.json({ error: "bad_request", message: "This share link is an upload dropbox, not a read link." }, 400);
  }

  let body: { password?: string; email?: string; download?: boolean; path?: string } = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const password = body.password ?? c.req.header("X-Share-Password") ?? undefined;
  const cred = await verifyShareCredentials(share, password, body.email);
  if (!cred.ok) {
    return c.json({ error: cred.error, message: cred.message }, cred.status);
  }

  await c.env.DB.prepare("UPDATE share_links SET use_count = use_count + 1 WHERE id = ?")
    .bind(share.id)
    .run();

  const serveFile = async (file: FileRecord) => {
    if (body.download) {
      const obj = await c.env.BLOBS.get(file.r2_key);
      if (!obj) return c.json({ error: "not_found", message: "File blob missing." }, 404);
      const headers = new Headers({ "Content-Length": String(file.size_bytes) });
      applySafeBlobHeaders(headers, file.format, file.filename, true);
      return new Response(obj.body, { status: 200, headers });
    }

    let previewText: string | null = null;
    if (file.is_binary === 0 && file.size_bytes <= 256 * 1024) {
      const obj = await c.env.BLOBS.get(file.r2_key);
      if (obj) previewText = await obj.text();
    }

    return c.json({
      kind: "read",
      file: toFileEntryDTO(file),
      preview_text: previewText,
    });
  };

  if (share.document_id) {
    const file = await c.env.DB.prepare(
      "SELECT * FROM files WHERE document_id = ? AND drive_id = ? AND deleted_at IS NULL"
    )
      .bind(share.document_id, share.drive_id)
      .first<FileRecord>();
    if (!file) return c.json({ error: "not_found", message: "Shared file no longer exists." }, 404);
    return serveFile(file);
  }

  // Folder share
  if (body.path) {
    let targetPath: string;
    try {
      targetPath = normalizePath(body.path);
    } catch (err) {
      return c.json({ error: "bad_request", message: String(err) }, 400);
    }
    if (
      share.folder_prefix &&
      targetPath !== share.folder_prefix &&
      !targetPath.startsWith(`${share.folder_prefix}/`)
    ) {
      return c.json({ error: "scope_denied", message: "Requested path is outside the shared folder." }, 403);
    }

    const file = await c.env.DB.prepare(
      "SELECT * FROM files WHERE drive_id = ? AND path = ? AND deleted_at IS NULL"
    )
      .bind(share.drive_id, targetPath)
      .first<FileRecord>();
    if (!file) return c.json({ error: "not_found", message: "File not found in shared folder." }, 404);
    return serveFile(file);
  }

  const where: string[] = ["drive_id = ?", "deleted_at IS NULL"];
  const binds: unknown[] = [share.drive_id];
  if (share.folder_prefix) {
    where.push("(path = ? OR path LIKE ? ESCAPE '\\')");
    binds.push(share.folder_prefix, `${escapeLikePrefix(share.folder_prefix)}/%`);
  }

  const rows = await c.env.DB.prepare(
    `SELECT * FROM files WHERE ${where.join(" AND ")} ORDER BY path ASC LIMIT 500`
  )
    .bind(...binds)
    .all<FileRecord>();

  return c.json({
    kind: "read",
    folder_prefix: share.folder_prefix,
    files: rows.results.map(toFileEntryDTO),
  });
});

publicShareRoutes.post("/:token/upload", async (c) => {
  const res = await loadActiveShare(c.env.DB, c.req.param("token")!);
  if (!res.ok) {
    return c.json({ error: res.status === 410 ? "share_expired" : "not_found", message: res.message }, res.status);
  }
  const share = res.share;
  if (share.kind !== "dropbox") {
    return c.json({ error: "bad_request", message: "This share link is read-only and does not accept uploads." }, 400);
  }

  const contentType = c.req.header("Content-Type") || "";
  let rawFilename = c.req.query("filename") || "";
  let password = c.req.query("password") || c.req.header("X-Share-Password") || undefined;
  let email = c.req.query("email") || undefined;
  let declaredFormat: string | undefined;
  let bytes: Uint8Array;

  if (contentType.includes("multipart/form-data")) {
    const form = await c.req.formData();
    const filePart = form.get("file");
    if (!filePart || typeof filePart === "string") {
      return c.json({ error: "bad_request", message: "multipart form field 'file' is required." }, 400);
    }
    const uploaded = filePart as File;
    rawFilename = String(form.get("filename") || uploaded.name || rawFilename);
    const formPassword = form.get("password");
    if (typeof formPassword === "string" && formPassword) password = formPassword;
    const formEmail = form.get("email");
    if (typeof formEmail === "string" && formEmail) email = formEmail;
    declaredFormat = uploaded.type || undefined;
    bytes = new Uint8Array(await uploaded.arrayBuffer());
  } else {
    declaredFormat = contentType || undefined;
    bytes = new Uint8Array(await c.req.arrayBuffer());
  }

  const cred = await verifyShareCredentials(share, password, email);
  if (!cred.ok) {
    return c.json({ error: cred.error, message: cred.message }, cred.status);
  }

  let cleanRelPath: string;
  try {
    cleanRelPath = normalizePath(rawFilename);
  } catch {
    return c.json({ error: "bad_request", message: "A valid filename is required." }, 400);
  }

  const requestedPath = share.folder_prefix ? `${share.folder_prefix}/${cleanRelPath}` : cleanRelPath;
  if (isProtectedAgentFile(requestedPath)) {
    return c.json({ error: "protected_file", message: "Uploading protected agent instruction files is not allowed." }, 403);
  }

  // A dropbox is write-only for anonymous visitors: never overwrite an existing
  // file. If the name is taken, store the upload under "name (2).ext", etc.
  let fullPath = "";
  for (let attempt = 1; attempt <= MAX_DROPBOX_RENAME_ATTEMPTS + 1; attempt++) {
    const candidate =
      attempt <= MAX_DROPBOX_RENAME_ATTEMPTS
        ? dropboxCandidatePath(requestedPath, attempt)
        : dropboxCandidatePath(requestedPath, crypto.randomUUID().slice(0, 8));
    const taken = await c.env.DB.prepare(
      "SELECT 1 AS taken FROM files WHERE drive_id = ? AND path = ? AND deleted_at IS NULL"
    )
      .bind(share.drive_id, candidate)
      .first<{ taken: number }>();
    if (!taken) {
      fullPath = candidate;
      break;
    }
  }
  if (!fullPath) {
    return c.json({ error: "conflict", message: "A file with this name already exists." }, 409);
  }

  const policy = await getDrivePolicy(c.env.DB, share.workspace_id, share.drive_id);
  const quota = await enforceDriveQuota(
    c.env.DB,
    share.drive_id,
    bytes.byteLength,
    policy,
    0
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

  const actor = `dropbox:${share.label || share.token_prefix}`;
  const docId = `doc_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const stub = c.env.DRIVE_COORDINATOR.getByName(share.drive_id);
  const claim = await stub.claimRevision({
    documentId: docId,
    allowStale: true,
    knownRevision: 0,
  });
  const rev = claim.nextRevision;
  const r2Key = `drives/${share.drive_id}/docs/${docId}/r${rev}`;
  const hash = await sha256Hex(bytes);
  const { folderId, filename } = splitPath(fullPath);
  const { format, isBinary } = inferMimeAndBinary(fullPath, declaredFormat);
  const now = new Date().toISOString();

  await c.env.BLOBS.put(r2Key, bytes, {
    httpMetadata: { contentType: format },
    customMetadata: { document_id: docId, revision: String(rev), sha256: hash },
  });

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO files
       (document_id, drive_id, path, filename, folder_id, format, is_binary, size_bytes, revision, sha256, r2_key, external_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    ).bind(
      docId,
      share.drive_id,
      fullPath,
      filename,
      folderId,
      format,
      isBinary ? 1 : 0,
      bytes.byteLength,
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
      share.drive_id,
      rev,
      bytes.byteLength,
      hash,
      r2Key,
      actor,
      email ? `dropbox upload by ${email}` : "dropbox upload",
      now
    ),
    c.env.DB.prepare("UPDATE share_links SET use_count = use_count + 1 WHERE id = ?").bind(share.id),
  ]);

  await stub.publishEvent({
    type: "file.created",
    drive_id: share.drive_id,
    document_id: docId,
    path: fullPath,
    revision: rev,
    actor,
    meta: { share_id: share.id, uploader_email: email || null },
  });

  const saved = await c.env.DB.prepare("SELECT * FROM files WHERE document_id = ?")
    .bind(docId)
    .first<FileRecord>();

  if (saved) {
    runInBackground(
      c,
      Promise.all([
        postWriteIndexing(c.env, share.drive_id, saved, bytes),
        pruneRevisions(c.env.DB, c.env.BLOBS, share.drive_id, docId, policy),
        dispatchMatchingWebhooks(c.env.DB, share.drive_id, "file.created", fullPath, {
          document_id: docId,
          revision: rev,
          actor,
          size_bytes: bytes.byteLength,
        }),
      ])
    );
  }

  return c.json({ file: toFileEntryDTO(saved!) }, 201);
});
