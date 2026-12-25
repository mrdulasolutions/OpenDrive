import { Hono } from "hono";
import { canWrite, generateSecretToken, sha256Hex } from "../auth";
import type { AppBindings, AppContext, AppVariables } from "./helpers";
import { resolveDrive } from "./helpers";

export const finderRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();
const lifetime = 12 * 60 * 60;
const expired = { error: "expired", message: "Click Open in Finder again to get a new link." };

// The browser sends its workspace credential only to this authenticated API.
// A link contains a one-use random ticket, never the workspace or drive token.
finderRoutes.post("/", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key" || auth.tokenId.startsWith("sso_")) {
    return c.json({ error: "forbidden", message: "Use a workspace key to connect Finder." }, 403);
  }
  const body = await c.req.json<{ drive_id: string; read_only: boolean; remember?: boolean }>();
  if (!body || typeof body.drive_id !== "string" || typeof body.read_only !== "boolean" ||
      (body.remember !== undefined && typeof body.remember !== "boolean")) {
    return c.json({ error: "bad_request" }, 400);
  }
  if (!body.read_only && !canWrite(auth)) {
    return c.json({ error: "read_only", message: "Choose View only for this workspace key." }, 403);
  }
  const drive = await resolveDrive(c.env.DB, auth.workspaceId, body.drive_id);
  if (!drive || drive.id !== body.drive_id) return c.json({ error: "not_found" }, 404);
  // The server records the browser's opt-in on the request, never in the
  // app URL. An ordinary 12-hour grant cannot opt itself into persistence.
  const id = (body.remember === true ? "mac_" : "") + crypto.randomUUID();
  const ticket = crypto.randomUUID() + crypto.randomUUID();
  const db = c.env.DB;
  const expires = new Date(Date.now() + 120_000).toISOString();
  await db.batch([
    db.prepare("DELETE FROM finder_requests WHERE expires_at <= ?").bind(new Date().toISOString()),
    db.prepare(
      `INSERT INTO finder_requests (id, ticket_hash, workspace_id, key_id, drive_id, access, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, await sha256Hex(ticket), auth.workspaceId, auth.tokenId, drive.id,
      body.read_only ? "read" : "read_write", expires),
  ]);
  c.header("Cache-Control", "no-store");
  return c.json({ id, ticket, remember: body.remember === true, expires_at: expires }, 201);
});

// Claim and mint in the same D1 transaction. A racing second request cannot
// obtain a credential. Recheck the parent key and role at redemption time.
export async function claimFinder(c: AppContext) {
  const body = await c.req.json<{ ticket?: string }>();
  if (typeof body?.ticket !== "string" || body.ticket.length !== 72) return c.json(expired, 410);
  const hash = await sha256Hex(body.ticket);
  const db = c.env.DB;
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + lifetime * 1000).toISOString();
  const { token, displayPrefix } = generateSecretToken("od_sbx");
  type Mount = { id: string; drive_id: string; name: string; slug: string; access: string };
  const [claimed, , details] = await db.batch<Mount>([
    db.prepare(
      `INSERT INTO sandbox_tokens
        (id, workspace_id, drive_id, folder_prefix, name, prefix, token_hash, access, ttl_seconds, expires_at, created_by, created_at)
       SELECT 'sbx_' || r.id, r.workspace_id, r.drive_id, '', 'Finder', ?, ?, r.access, ?, ?, 'key:' || k.name, ?
       FROM finder_requests r JOIN api_keys k ON k.id = r.key_id AND k.workspace_id = r.workspace_id
       WHERE r.ticket_hash = ? AND r.state = 'pending' AND r.expires_at > ? AND k.revoked_at IS NULL
       AND (r.access = 'read' OR k.role IN ('admin','read_write'))`
    ).bind(displayPrefix, await sha256Hex(token), lifetime, expires, now, hash, now),
    db.prepare(
      `INSERT INTO sandbox_issuers (token_id, key_id)
       SELECT s.id, r.key_id FROM finder_requests r JOIN sandbox_tokens s ON s.id='sbx_' || r.id
       WHERE r.ticket_hash=? AND r.state='pending'`
    ).bind(hash),
    db.prepare(
      `UPDATE finder_requests SET state = 'opening'
       WHERE ticket_hash = ? AND state = 'pending' AND EXISTS
       (SELECT 1 FROM sandbox_tokens s WHERE s.id = 'sbx_' || finder_requests.id)
       RETURNING id, drive_id, access,
        (SELECT name FROM drives WHERE drives.id = finder_requests.drive_id) AS name,
        (SELECT slug FROM drives WHERE drives.id = finder_requests.drive_id) AS slug`
    ).bind(hash),
  ]);
  if (claimed.meta.changes !== 1 || !details.results.length) return c.json(expired, 410);
  c.header("Cache-Control", "no-store");
  return c.json({ ...details.results[0], remember: details.results[0].id.startsWith("mac_"), token, expires_at: expires });
}

finderRoutes.get("/:id", async (c) => {
  const auth = c.get("auth");
  const row = await c.env.DB.prepare(
    "SELECT state FROM finder_requests WHERE id = ? AND workspace_id = ? AND key_id = ? AND expires_at > ?"
  ).bind(c.req.param("id"), auth.workspaceId, auth.tokenId, new Date().toISOString()).first<{ state: string }>();
  c.header("Cache-Control", "no-store");
  return row ? c.json(row) : c.json(expired, 410);
});

// Revalidate the original drive, role and issuing key on every reconnect.
finderRoutes.post("/:id/resume", async (c) => {
  const auth = c.get("auth");
  const id = c.req.param("id");
  if (!id.startsWith("mac_") || auth.tokenType !== "sandbox_token" || auth.tokenId !== "sbx_" + id) {
    return c.json({ error: "forbidden" }, 403);
  }
  const row = await c.env.DB.prepare(
    `SELECT s.drive_id,s.access,d.name,d.slug FROM sandbox_tokens s
     JOIN drives d ON d.id=s.drive_id AND d.workspace_id=s.workspace_id
     WHERE s.id=? AND s.workspace_id=? AND s.revoked_at IS NULL AND s.ttl_seconds=0 AND s.expires_at=''`
  ).bind(auth.tokenId, auth.workspaceId).first();
  c.header("Cache-Control", "no-store");
  return row ? c.json(row) : c.json(expired, 410);
});

finderRoutes.post("/:id/close", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "sandbox_token" || auth.tokenId !== "sbx_" + c.req.param("id")) {
    return c.json({ error: "forbidden" }, 403);
  }
  await c.env.DB.prepare("UPDATE sandbox_tokens SET revoked_at = ? WHERE id = ? AND workspace_id = ?")
    .bind(new Date().toISOString(), auth.tokenId, auth.workspaceId).run();
  return c.json({ ok: true });
});

finderRoutes.post("/:id/result", async (c) => {
  const auth = c.get("auth");
  const id = c.req.param("id");
  if (auth.tokenType !== "sandbox_token" || auth.tokenId !== "sbx_" + id) {
    return c.json({ error: "forbidden" }, 403);
  }
  const { state } = await c.req.json<{ state: string }>();
  // Upgrade only after this Mac has both mounted the volume and put its
  // drive-only pass in Keychain. Interrupted setups and older apps stay timed.
  if (state === "saved") {
    if (!id.startsWith("mac_")) return c.json({ error: "forbidden" }, 403);
    const now = new Date().toISOString();
    const [saved] = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE sandbox_tokens SET ttl_seconds=0,expires_at='',name='Finder · Saved Mac'
         WHERE id=? AND workspace_id=? AND revoked_at IS NULL AND expires_at>?
         AND EXISTS (SELECT 1 FROM finder_requests r JOIN api_keys k ON k.id=r.key_id AND k.workspace_id=r.workspace_id
           WHERE r.id=? AND r.workspace_id=sandbox_tokens.workspace_id AND r.drive_id=sandbox_tokens.drive_id
           AND r.state='opening' AND r.expires_at>? AND r.access=sandbox_tokens.access
           AND k.revoked_at IS NULL AND (r.access='read' OR k.role IN ('admin','read_write')))`
      ).bind(auth.tokenId, auth.workspaceId, now, id, now),
      c.env.DB.prepare(
        `UPDATE finder_requests SET state='saved' WHERE id=? AND state='opening'
         AND EXISTS (SELECT 1 FROM sandbox_tokens WHERE id=? AND ttl_seconds=0 AND revoked_at IS NULL)`
      ).bind(id, auth.tokenId),
    ]);
    return saved.meta.changes === 1 ? c.json({ ok:true }) : c.json(expired, 410);
  }
  if (!["mounted", "connected", "opened", "busy", "failed"].includes(state)) return c.json({ error: "bad_request" }, 400);
  const db = c.env.DB;
  const update = db.prepare(
    "UPDATE finder_requests SET state = ? WHERE id = ? AND state = 'opening' AND workspace_id = ?"
  ).bind(state, id, auth.workspaceId);
  // An existing mount already has its own credential. Retire unused grants.
  const statements = [update];
  if (state !== "mounted" && state !== "connected") {
    statements.push(db.prepare(
      `UPDATE sandbox_tokens SET revoked_at = ? WHERE id = ? AND EXISTS
       (SELECT 1 FROM finder_requests WHERE id = ? AND state = ?)`
    ).bind(new Date().toISOString(), auth.tokenId, id, state));
  }
  const [res] = await db.batch(statements);
  return res.meta.changes === 1 ? c.json({ ok: true }) : c.json(expired, 410);
});
