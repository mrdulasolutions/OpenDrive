import { checkDriveScope, extractBearerToken, lookupCredential, sha256Hex } from "../auth";
import type { AuthContext } from "../types";
import { type AppContext, resolveDrive } from "./helpers";
import { browserSession } from "./passkeys";

// Native downloads and WebSocket upgrades cannot set a bearer header. Each
// ticket is bound to one GET, one origin, one path and a 30 second lifetime.
export async function issueBrowserTicket(c: AppContext) {
  const auth = c.get("auth");
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId")!);
  if (!drive || !checkDriveScope(auth, drive.id)) return c.json({error: "forbidden"}, 403);
  const {kind, document_id} = await c.req.json<{kind: string; document_id?: string}>();
  const db = c.env.DB;
  let path = "/v1/drives/" + encodeURIComponent(drive.id);
  if (kind === "events") {
    if (!await canStream(db, auth, drive.id)) return c.json({ poll: true });
    path += "/events";
  } else if (kind === "download" && typeof document_id === "string" && /^doc_[a-z0-9_-]+$/i.test(document_id)) {
    path += "/files/" + document_id + "/content";
  } else {
    return c.json({error: "bad_request"}, 400);
  }
  if (auth.tokenId.startsWith("sso_")) return c.json({error: "forbidden"}, 403);
  const ticket = crypto.randomUUID() + crypto.randomUUID();
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM browser_tickets WHERE expires_at<=?").bind(now),
    db.prepare(`INSERT INTO browser_tickets (ticket_hash,origin,path,token_id,token_type,marker,expires_at)
      VALUES (?,?,?,?,?,?,?)`).bind(await sha256Hex(ticket), new URL(c.req.url).origin, path, auth.tokenId,
      auth.tokenType, auth.sessionHash ? extractBearerToken(c.req.raw) : null, now + 30000),
  ]);
  return c.json({ ticket, path });
}

export async function canStream(db: D1Database, auth: AuthContext, driveId: string) {
  // The live feed includes unsaved edits and drive-wide collaboration data.
  // Filtered clients use the permission-checked event journal instead.
  return auth.tokenType === "api_key" && !auth.tokenId.startsWith("sso_") &&
    !await db.prepare("SELECT 1 FROM folder_acls WHERE drive_id=? LIMIT 1").bind(driveId).first();
}

export async function redeemBrowserTicket(c: AppContext, ticket: string): Promise<AuthContext | null> {
  if (c.req.method !== "GET" || ticket.length !== 72) return null;
  const url = new URL(c.req.url);
  if (c.req.header("Origin") && c.req.header("Origin") !== url.origin) return null;
  const events = url.pathname.endsWith("/events");
  if (events !== (c.req.header("Upgrade")?.toLowerCase() === "websocket")) return null;
  if (!events && (url.searchParams.get("raw") !== "1" || [...url.searchParams].length !== 2)) return null;
  const row = await c.env.DB.prepare(
    `DELETE FROM browser_tickets WHERE ticket_hash=? AND path=? AND origin=? AND expires_at>?
     RETURNING token_id,token_type,marker`
  ).bind(await sha256Hex(ticket), url.pathname, url.origin, Date.now())
    .first<{token_id: string; token_type: string; marker: string | null}>();
  if (!row) return null;
  // Check revocation and current role again. File reads run the normal path
  // and folder checks. Passkey tickets also require the browser's session.
  if (row.marker) return browserSession(c, row.marker);
  return lookupCredential(c.env.DB, {id: row.token_id}, row.token_type === "sandbox_token");
}
