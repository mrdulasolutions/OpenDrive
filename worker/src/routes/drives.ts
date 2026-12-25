import { Hono } from "hono";
import { canAdmin, canWrite, checkDriveScope } from "../auth";
import type { DriveRecord } from "../types";
import type { AppBindings, AppVariables } from "./helpers";
import { recordAudit, resolveDrive, slugify } from "./helpers";

export const driveRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

/**
 * GET /v1/drives — lists drives accessible to the caller.
 */
driveRoutes.get("/", async (c) => {
  const auth = c.get("auth");
  let result;
  if (auth.tokenType === "sandbox_token" && auth.scopedDriveId) {
    result = await c.env.DB.prepare(
      "SELECT * FROM drives WHERE workspace_id = ? AND id = ? ORDER BY created_at ASC"
    )
      .bind(auth.workspaceId, auth.scopedDriveId)
      .all<DriveRecord>();
  } else {
    result = await c.env.DB.prepare(
      "SELECT * FROM drives WHERE workspace_id = ? ORDER BY is_default DESC, created_at ASC"
    )
      .bind(auth.workspaceId)
      .all<DriveRecord>();
  }

  return c.json({
    drives: result.results.map((d) => ({
      ...d,
      is_default: d.is_default === 1,
    })),
  });
});

/**
 * POST /v1/drives — creates a new shared drive in the workspace (API keys with write/admin only).
 */
driveRoutes.post("/", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key" || !canWrite(auth)) {
    return c.json({ error: "forbidden", message: "Creating drives requires a read_write or admin API key." }, 403);
  }

  const body = await c.req.json<{ name?: string; description?: string; slug?: string }>();
  const name = (body.name || "").trim();
  if (!name) {
    return c.json({ error: "bad_request", message: "Drive name is required." }, 400);
  }

  const driveId = `drv_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const slug = slugify(body.slug || name);
  const now = new Date().toISOString();

  try {
    await c.env.DB.prepare(
      "INSERT INTO drives (id, workspace_id, name, slug, description, is_default, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)"
    )
      .bind(driveId, auth.workspaceId, name, slug, (body.description || "").trim(), now)
      .run();
  } catch (err) {
    return c.json(
      { error: "conflict", message: `Drive with slug '${slug}' already exists.`, detail: String(err) },
      409
    );
  }

  await recordAudit(c.env.DB, auth, "drive.create", driveId, driveId, { name, slug });

  return c.json(
    {
      drive: {
        id: driveId,
        workspace_id: auth.workspaceId,
        name,
        slug,
        description: (body.description || "").trim(),
        is_default: false,
        created_at: now,
      },
    },
    201
  );
});

/**
 * GET /v1/drives/:driveId — fetches metadata for a single drive.
 */
driveRoutes.get("/:driveId", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId"));
  if (!drive) {
    return c.json({ error: "not_found", message: "Drive not found." }, 404);
  }
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token is not authorized for this drive." }, 403);
  }

  const stats = await c.env.DB.prepare(
    `SELECT COUNT(*) AS file_count, COALESCE(SUM(size_bytes), 0) AS total_bytes
     FROM files WHERE drive_id = ? AND deleted_at IS NULL`
  )
    .bind(drive.id)
    .first<{ file_count: number; total_bytes: number }>();

  return c.json({
    drive: {
      ...drive,
      is_default: drive.is_default === 1,
      file_count: stats?.file_count ?? 0,
      total_bytes: stats?.total_bytes ?? 0,
    },
  });
});

/**
 * DELETE /v1/drives/:driveId — deletes a non-default drive (admin API key only).
 */
driveRoutes.delete("/:driveId", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Deleting a drive requires an admin API key." }, 403);
  }

  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId"));
  if (!drive) {
    return c.json({ error: "not_found", message: "Drive not found." }, 404);
  }
  if (drive.is_default === 1) {
    return c.json({ error: "bad_request", message: "Cannot delete the workspace default drive." }, 400);
  }

  // Clean up associated R2 blobs
  const blobs = await c.env.DB.prepare(
    "SELECT DISTINCT r2_key FROM file_revisions WHERE drive_id = ?"
  )
    .bind(drive.id)
    .all<{ r2_key: string }>();

  for (const row of blobs.results) {
    await c.env.BLOBS.delete(row.r2_key);
  }

  await c.env.DB.prepare("DELETE FROM drives WHERE id = ?").bind(drive.id).run();
  await recordAudit(c.env.DB, auth, "drive.delete", drive.id, drive.id, { name: drive.name });

  return c.json({ deleted: true, drive_id: drive.id });
});

/**
 * GET /v1/drives/:driveId/events — live WebSocket stream (via DriveCoordinator DO)
 * or HTTP polling change journal (?since_seq=0&limit=100).
 */
driveRoutes.get("/:driveId/events", async (c) => {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId"));
  if (!drive) {
    return c.json({ error: "not_found", message: "Drive not found." }, 404);
  }
  if (!checkDriveScope(auth, drive.id)) {
    return c.json({ error: "scope_denied", message: "Token is not authorized for this drive." }, 403);
  }

  const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);

  if (c.req.header("Upgrade")?.toLowerCase() === "websocket") {
    // Only the guard can attach a session. Never pass a browser cookie into
    // the coordinator or trust a client-supplied internal header.
    const headers = new Headers(c.req.raw.headers);
    headers.delete("Cookie");
    headers.delete("X-OpenDrive-Session-Hash");
    if (auth.sessionHash) headers.set("X-OpenDrive-Session-Hash", auth.sessionHash);
    return stub.fetch(new Request(c.req.raw, { headers }));
  }

  const sinceSeq = Number(c.req.query("since_seq") || "0");
  const limit = Number(c.req.query("limit") || "100");
  const events = await stub.listEvents(Number.isFinite(sinceSeq) ? sinceSeq : 0, Number.isFinite(limit) ? limit : 100);

  // Filter events by sandbox folder prefix if applicable
  const filtered =
    auth.tokenType === "sandbox_token" && auth.scopedFolderPrefix
      ? events.filter(
          (e) =>
            e.path === auth.scopedFolderPrefix ||
            e.path.startsWith(`${auth.scopedFolderPrefix}/`)
        )
      : events;

  const latestSeq = events.length > 0 ? events[events.length - 1].seq : sinceSeq;
  return c.json({
    drive_id: drive.id,
    since_seq: sinceSeq,
    latest_seq: latestSeq,
    events: filtered,
  });
});
