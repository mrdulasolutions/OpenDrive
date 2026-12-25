import { Hono } from "hono";
import { generateSecretToken, sha256Hex } from "../auth";
import type { AppBindings, AppVariables } from "./helpers";
import { slugify } from "./helpers";

export const publicAdminRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();
export const authedAdminRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

/**
 * GET /v1/status — tells clients/console whether the instance has been bootstrapped.
 */
publicAdminRoutes.get("/status", async (c) => {
  const row = await c.env.DB.prepare("SELECT COUNT(*) AS count FROM workspaces").first<{
    count: number;
  }>();
  return c.json({
    service: "opendrive",
    version: "0.1.0",
    bootstrapped: (row?.count ?? 0) > 0,
  });
});

/**
 * POST /v1/bootstrap — one-time initialization for a fresh self-hosted OpenDrive instance.
 * Creates the initial organization, workspace, default drive, and admin API key.
 */
publicAdminRoutes.post("/bootstrap", async (c) => {
  const existing = await c.env.DB.prepare("SELECT COUNT(*) AS count FROM workspaces").first<{
    count: number;
  }>();
  if ((existing?.count ?? 0) > 0) {
    return c.json(
      {
        error: "already_bootstrapped",
        message: "This OpenDrive instance is already initialized. Sign in with an existing API key.",
      },
      409
    );
  }

  let body: {
    org_name?: string;
    workspace_name?: string;
    drive_name?: string;
    key_name?: string;
  } = {};
  try {
    body = await c.req.json();
  } catch {
    // Allow empty body with sensible defaults
  }

  const now = new Date().toISOString();
  const orgId = `org_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const wsId = `ws_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const driveId = `drv_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const keyId = `key_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

  const orgName = (body.org_name || "Default Organization").trim();
  const wsName = (body.workspace_name || "Main Workspace").trim();
  const driveName = (body.drive_name || "Shared").trim();
  const keyName = (body.key_name || "bootstrap-admin").trim();
  if (/^user:/i.test(keyName)) return c.json({ error: "reserved_key_name" }, 400);

  const { token, displayPrefix } = generateSecretToken("od_key");
  const keyHash = await sha256Hex(token);

  // The COUNT check above is only a fast path: two concurrent bootstraps can
  // both pass it. D1 runs a batch as one serialized transaction, so every
  // insert is guarded to apply only while no other workspace exists. The
  // batch that loses the race writes nothing and gets a 409.
  const onlyOurs = "NOT EXISTS (SELECT 1 FROM workspaces WHERE id <> ?)";
  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO organizations (id, name, slug, created_at)
       SELECT ?, ?, ?, ? WHERE ${onlyOurs}`
    ).bind(orgId, orgName, slugify(orgName), now, wsId),
    c.env.DB.prepare(
      `INSERT INTO workspaces (id, org_id, name, slug, default_drive_id, created_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE ${onlyOurs} AND EXISTS (SELECT 1 FROM organizations WHERE id = ?)`
    ).bind(wsId, orgId, wsName, slugify(wsName), driveId, now, wsId, orgId),
    c.env.DB.prepare(
      `INSERT INTO drives (id, workspace_id, name, slug, description, is_default, created_at)
       SELECT ?, ?, ?, ?, ?, 1, ? WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?)`
    ).bind(driveId, wsId, driveName, slugify(driveName), "Default shared drive for humans and AI agents", now, wsId),
    c.env.DB.prepare(
      `INSERT INTO api_keys (id, workspace_id, name, prefix, key_hash, role, created_at)
       SELECT ?, ?, ?, ?, ?, 'admin', ? WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?)`
    ).bind(keyId, wsId, keyName, displayPrefix, keyHash, now, wsId),
  ]);

  if ((results[3]?.meta.changes ?? 0) !== 1) {
    return c.json(
      {
        error: "already_bootstrapped",
        message: "This OpenDrive instance is already initialized. Sign in with an existing API key.",
      },
      409
    );
  }

  return c.json(
    {
      organization: { id: orgId, name: orgName, slug: slugify(orgName) },
      workspace: { id: wsId, name: wsName, slug: slugify(wsName), default_drive_id: driveId },
      drive: { id: driveId, name: driveName, slug: slugify(driveName), is_default: true },
      api_key: {
        id: keyId,
        name: keyName,
        role: "admin",
        prefix: displayPrefix,
        secret: token,
      },
    },
    201
  );
});

/**
 * GET /v1/workspace — returns authenticated caller identity & workspace metadata.
 */
authedAdminRoutes.get("/workspace", async (c) => {
  const auth = c.get("auth");
  const ws = await c.env.DB.prepare(
    `SELECT w.id, w.org_id, w.name, w.slug, w.default_drive_id, w.created_at,
            o.name AS org_name, o.slug AS org_slug
     FROM workspaces w
     JOIN organizations o ON o.id = w.org_id
     WHERE w.id = ?`
  )
    .bind(auth.workspaceId)
    .first();

  return c.json({
    workspace: ws,
    auth: {
      token_type: auth.tokenType,
      token_id: auth.tokenId,
      actor: auth.actor,
      role: auth.role,
      scoped_drive_id: auth.scopedDriveId ?? null,
      scoped_folder_prefix: auth.scopedFolderPrefix ?? null,
      expires_at: auth.expiresAt ?? null,
    },
  });
});

/**
 * GET /v1/audit — returns recent workspace audit trail (workspace API keys only).
 */
authedAdminRoutes.get("/audit", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") {
    return c.json({ error: "forbidden", message: "Sandbox tokens cannot view workspace audit logs." }, 403);
  }
  const parsedLimit = Math.floor(Number(c.req.query("limit") || 50));
  const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 200) : 50;
  const rows = await c.env.DB.prepare(
    `SELECT id, workspace_id, drive_id, actor, token_type, action, resource_id, details_json, created_at
     FROM audit_events
     WHERE workspace_id = ?
     ORDER BY created_at DESC
     LIMIT ?`
  )
    .bind(auth.workspaceId, limit)
    .all();

  return c.json({ events: rows.results });
});

/**
 * GET /v1/usage — live workspace storage, file/revision counts, per-drive breakdown, and configured limits.
 */
authedAdminRoutes.get("/usage", async (c) => {
  const auth = c.get("auth");

  const driveStats = await c.env.DB.prepare(
    `SELECT d.id AS drive_id, d.name, d.slug,
            COUNT(CASE WHEN f.deleted_at IS NULL THEN 1 END) AS active_files,
            COUNT(CASE WHEN f.deleted_at IS NOT NULL THEN 1 END) AS trashed_files,
            COALESCE(SUM(CASE WHEN f.deleted_at IS NULL THEN f.size_bytes ELSE 0 END), 0) AS active_bytes,
            COALESCE(SUM(CASE WHEN f.deleted_at IS NOT NULL THEN f.size_bytes ELSE 0 END), 0) AS trashed_bytes
     FROM drives d
     LEFT JOIN files f ON f.drive_id = d.id
     WHERE d.workspace_id = ?
     GROUP BY d.id
     ORDER BY d.is_default DESC, d.created_at ASC`
  )
    .bind(auth.workspaceId)
    .all<{
      drive_id: string;
      name: string;
      slug: string;
      active_files: number;
      trashed_files: number;
      active_bytes: number;
      trashed_bytes: number;
    }>();

  const revTotals = await c.env.DB.prepare(
    `SELECT COUNT(*) AS revision_count, COALESCE(SUM(r.size_bytes), 0) AS total_revision_bytes
     FROM file_revisions r
     JOIN drives d ON d.id = r.drive_id
     WHERE d.workspace_id = ?`
  )
    .bind(auth.workspaceId)
    .first<{ revision_count: number; total_revision_bytes: number }>();

  const totals = driveStats.results.reduce(
    (acc, d) => ({
      active_files: acc.active_files + Number(d.active_files || 0),
      trashed_files: acc.trashed_files + Number(d.trashed_files || 0),
      active_bytes: acc.active_bytes + Number(d.active_bytes || 0),
      trashed_bytes: acc.trashed_bytes + Number(d.trashed_bytes || 0),
    }),
    { active_files: 0, trashed_files: 0, active_bytes: 0, trashed_bytes: 0 }
  );

  return c.json({
    usage: {
      ...totals,
      revision_count: Number(revTotals?.revision_count || 0),
      total_r2_bytes: Number(revTotals?.total_revision_bytes || totals.active_bytes + totals.trashed_bytes),
      drives: driveStats.results,
    },
    limits: {
      direct_upload_max_bytes: 100 * 1024 * 1024, // 100 MB Workers single-request cap
      multipart_chunk_bytes: 16 * 1024 * 1024, // 16 MiB per streamed chunk
      multipart_max_file_bytes: 5 * 1024 * 1024 * 1024 * 1024, // 5 TiB R2 object max
      grep_max_file_bytes: Number(c.env.MAX_INLINE_GREP_BYTES || "2097152"),
      restore_window_seconds: Number(c.env.RESTORE_WINDOW_SECONDS || "3600"),
      bulk_delete_threshold: Number(c.env.BULK_DELETE_SAFEGUARD_THRESHOLD || "10"),
      logo_max_bytes: 2 * 1024 * 1024,
    },
  });
});
