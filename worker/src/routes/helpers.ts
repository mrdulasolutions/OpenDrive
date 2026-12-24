import type { Context } from "hono";
import type { AuthContext, DriveRecord } from "../types";

export type AppBindings = Env;

export interface AppVariables {
  auth: AuthContext;
  requestId: string;
}

export type AppContext = Context<{ Bindings: AppBindings; Variables: AppVariables }>;

export function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || "drive";
}

/**
 * Resolves a drive by ID, slug, name, or "default" within the authenticated workspace.
 */
export async function resolveDrive(
  db: D1Database,
  workspaceId: string,
  driveRef: string
): Promise<DriveRecord | null> {
  if (driveRef === "default") {
    const ws = await db
      .prepare("SELECT default_drive_id FROM workspaces WHERE id = ?")
      .bind(workspaceId)
      .first<{ default_drive_id: string | null }>();
    if (ws?.default_drive_id) {
      const byDefault = await db
        .prepare("SELECT * FROM drives WHERE id = ? AND workspace_id = ?")
        .bind(ws.default_drive_id, workspaceId)
        .first<DriveRecord>();
      if (byDefault) return byDefault;
    }
    return db
      .prepare("SELECT * FROM drives WHERE workspace_id = ? ORDER BY is_default DESC, created_at ASC LIMIT 1")
      .bind(workspaceId)
      .first<DriveRecord>();
  }

  return db
    .prepare(
      `SELECT * FROM drives
       WHERE workspace_id = ? AND (id = ? OR slug = ? OR lower(name) = lower(?))
       LIMIT 1`
    )
    .bind(workspaceId, driveRef, driveRef, driveRef)
    .first<DriveRecord>();
}

export async function recordAudit(
  db: D1Database,
  auth: AuthContext,
  action: string,
  driveId: string | null,
  resourceId: string | null,
  details: Record<string, unknown> = {}
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO audit_events (id, workspace_id, drive_id, actor, token_type, action, resource_id, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      auth.workspaceId,
      driveId,
      auth.actor,
      auth.tokenType,
      action,
      resourceId,
      JSON.stringify(details),
      new Date().toISOString()
    )
    .run();
}
