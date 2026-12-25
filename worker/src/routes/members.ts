import { Hono } from "hono";
import { canAdmin, generateSecretToken, sha256Hex } from "../auth";
import { sendInviteEmail } from "../email";
import type { ApiKeyRole } from "../types";
import type { AppBindings, AppVariables } from "./helpers";
import { recordAudit, slugify } from "./helpers";

export const publicInviteRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();
export const memberRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

// Member API keys use the reserved user:<email> name. Revoke dependent
// temporary grants on a role change, including mounts and SSO-issued passes.
function cancelPendingMounts(db: D1Database, workspace: string, email: string) {
  return db.prepare(`DELETE FROM finder_requests WHERE workspace_id=? AND state='pending'
    AND key_id IN (SELECT id FROM api_keys WHERE workspace_id=? AND name=?)`)
    .bind(workspace, workspace, "user:" + email);
}

function revokeMemberPasses(db: D1Database, workspace: string, email: string, now: string) {
  return db.prepare(
    `UPDATE sandbox_tokens SET revoked_at=? WHERE workspace_id=? AND revoked_at IS NULL
       AND created_by IN (?,?,?)`
  ).bind(now, workspace, "key:user:" + email, "cf:" + email, "ts:" + email);
}

/**
 * POST /v1/invites/accept — redeems a single-use, 48-hour invite link over HTTPS
 * and mints a personal workspace key directly into the teammate's browser.
 */
publicInviteRoutes.post("/invites/accept", async (c) => {
  const body = await c.req.json<{ token?: string }>().catch(() => ({ token: "" }));
  const rawToken = (body.token || "").trim();
  if (!rawToken || !rawToken.startsWith("od_inv_")) {
    return c.json({ error: "bad_request", message: "Invalid invite link." }, 400);
  }

  const hash = await sha256Hex(rawToken);
  const invite = await c.env.DB.prepare(
    `SELECT id, workspace_id, user_id, email, display_name, role, expires_at, accepted_at
     FROM pending_invites
     WHERE token_hash = ?`
  )
    .bind(hash)
    .first<{
      id: string;
      workspace_id: string;
      user_id: string;
      email: string;
      display_name: string;
      role: ApiKeyRole;
      expires_at: string;
      accepted_at: string | null;
    }>();

  if (!invite) {
    return c.json({ error: "not_found", message: "Invite link not found." }, 404);
  }
  if (invite.accepted_at) {
    return c.json({ error: "already_used", message: "This invite link was already used." }, 410);
  }
  if (Date.parse(invite.expires_at) <= Date.now()) {
    return c.json({ error: "expired", message: "This invite link has expired. Ask an admin for a fresh invite." }, 410);
  }

  const now = new Date().toISOString();
  const keyId = "key_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const { token, displayPrefix } = generateSecretToken("od_key");
  const db = c.env.DB;
  // Claim and issue in one transaction. The membership is authoritative at
  // redemption time, even when an admin is changing it in another tab.
  const [issued] = await db.batch<{role: ApiKeyRole}>([
    db.prepare(
      `INSERT INTO api_keys (id,workspace_id,name,prefix,key_hash,role,created_at)
       SELECT ?,i.workspace_id,'user:' || i.email,?,?,m.role,?
       FROM pending_invites i JOIN workspace_members m
       ON m.workspace_id=i.workspace_id AND m.user_id=i.user_id
       WHERE i.id=? AND i.accepted_at IS NULL AND i.expires_at>?
       RETURNING role`
    ).bind(keyId, displayPrefix, await sha256Hex(token), now, invite.id, now),
    db.prepare(
      "UPDATE pending_invites SET accepted_at=? WHERE id=? AND EXISTS (SELECT 1 FROM api_keys WHERE id=?)"
    ).bind(now, invite.id, keyId),
    db.prepare(
      "UPDATE users SET last_seen_at=?, auth_provider='email_invite' WHERE id=? AND EXISTS (SELECT 1 FROM api_keys WHERE id=?)"
    ).bind(now, invite.user_id, keyId),
  ]);
  const role = issued.results[0]?.role;
  if (!role) return c.json({ error: "expired", message: "Ask an admin for a fresh invite." }, 410);

  return c.json({
    accepted: true,
    email: invite.email,
    role,
    api_key: {
      id: keyId,
      prefix: displayPrefix,
      secret: token,
      role,
    },
  });
});

/**
 * GET /v1/members — list all people invited to or signed into this workspace + configured invite sender.
 */
memberRoutes.get("/members", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") {
    return c.json({ error: "forbidden", message: "Temporary passes cannot view team members." }, 403);
  }

  const rows = await c.env.DB.prepare(
    `SELECT m.id, m.workspace_id, m.role, m.invited_by, m.created_at,
            u.id AS user_id, u.email, u.display_name, u.auth_provider, u.last_seen_at
     FROM workspace_members m
     JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = ?
     ORDER BY m.created_at ASC`
  )
    .bind(auth.workspaceId)
    .all();

  const brandRow = await c.env.DB.prepare(
    `SELECT b.invite_from_email
     FROM workspaces w
     LEFT JOIN org_branding b ON b.org_id = w.org_id
     WHERE w.id = ?`
  )
    .bind(auth.workspaceId)
    .first<{ invite_from_email: string | null }>();

  return c.json({
    members: rows.results,
    email_service: {
      binding_available: Boolean(c.env.EMAIL),
      from_email: brandRow?.invite_from_email || c.env.INVITE_FROM_EMAIL || "",
    },
  });
});

/**
 * POST /v1/members/invite — invite a teammate by email and optionally mint a personal key for them.
 * If Cloudflare Access or Tailscale SSO is enabled, their email automatically maps to this role!
 */
memberRoutes.post("/members/invite", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can invite team members." }, 403);
  }

  const body = await c.req.json<{
    email?: string;
    display_name?: string;
    role?: ApiKeyRole;
    mint_personal_key?: boolean;
    send_email?: boolean;
    from_email?: string;
  }>();

  const email = (body.email || "").trim().toLowerCase();
  if (!email || !email.includes("@")) {
    return c.json({ error: "bad_request", message: "A valid email address is required." }, 400);
  }
  const role: ApiKeyRole = body.role || "read_write";
  if (!["read", "read_write", "admin"].includes(role)) {
    return c.json({ error: "bad_request", message: "Role must be read, read_write, or admin." }, 400);
  }

  const displayName = (body.display_name || email.split("@")[0]).trim();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();

  let user = await c.env.DB.prepare("SELECT id FROM users WHERE lower(email) = ?")
    .bind(email)
    .first<{ id: string }>();

  const userId = user?.id || `usr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  if (!user) {
    await c.env.DB.prepare(
      "INSERT INTO users (id, email, display_name, auth_provider, created_at) VALUES (?, ?, ?, 'invite', ?)"
    )
      .bind(userId, email, displayName, now)
      .run();
  }

  const memberId = "mem_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);

  // Always create a single-use 48-hour invite link (never puts permanent keys in email!)
  const invBytes = new Uint8Array(24);
  crypto.getRandomValues(invBytes);
  const inviteToken =
    "od_inv_" +
    Array.from(invBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  const inviteHash = await sha256Hex(inviteToken);
  const inviteExpires = new Date(nowMs + 48 * 3600 * 1000).toISOString();
  const inviteId = `inv_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

  const db = c.env.DB;
  const statements = [
    db.prepare(
      `INSERT INTO workspace_members (id,workspace_id,user_id,role,invited_by,created_at)
       VALUES (?,?,?,?,?,?) ON CONFLICT(workspace_id,user_id) DO UPDATE SET role=excluded.role
       RETURNING id`
    ).bind(memberId, auth.workspaceId, userId, role, auth.actor, now),
    db.prepare("DELETE FROM pending_invites WHERE workspace_id=? AND user_id=? AND accepted_at IS NULL")
      .bind(auth.workspaceId, userId),
    db.prepare(
      `INSERT INTO pending_invites (id,workspace_id,user_id,email,display_name,role,token_hash,invited_by,expires_at,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).bind(inviteId, auth.workspaceId, userId, email, displayName, role, inviteHash, auth.actor, inviteExpires, now),
    db.prepare("UPDATE api_keys SET role=? WHERE workspace_id=? AND name=? AND revoked_at IS NULL")
      .bind(role, auth.workspaceId, "user:" + email),
    cancelPendingMounts(db, auth.workspaceId, email),
    revokeMemberPasses(db, auth.workspaceId, email, now),
  ];
  const inviteUrl = new URL(c.req.url).origin + "/?invite=" + encodeURIComponent(inviteToken);
  let personalKey: { id: string; secret: string; prefix: string } | null = null;
  if (body.mint_personal_key === true) {
    const keyId = "key_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    const { token, displayPrefix } = generateSecretToken("od_key");
    statements.push(db.prepare(
      "INSERT INTO api_keys (id,workspace_id,name,prefix,key_hash,role,created_at) VALUES (?,?,?,?,?,?,?)"
    ).bind(keyId, auth.workspaceId, "user:" + email, displayPrefix, await sha256Hex(token), role, now));
    personalKey = { id: keyId, secret: token, prefix: displayPrefix };
  }
  const [membership] = await db.batch<{id: string}>(statements);

  // Send transactional invite email via Cloudflare Email Service binding if requested
  let emailSent = false;
  let emailError: string | null = null;
  const wsMeta = await c.env.DB.prepare(
    `SELECT w.name AS ws_name, o.id AS org_id, o.name AS org_name,
            b.brand_name, b.accent_color, b.invite_from_email
     FROM workspaces w
     JOIN organizations o ON o.id = w.org_id
     LEFT JOIN org_branding b ON b.org_id = o.id
     WHERE w.id = ?`
  )
    .bind(auth.workspaceId)
    .first<{
      ws_name: string;
      org_id: string;
      org_name: string;
      brand_name: string | null;
      accent_color: string | null;
      invite_from_email: string | null;
    }>();

  const resolvedFrom = (
    body.from_email ||
    wsMeta?.invite_from_email ||
    c.env.INVITE_FROM_EMAIL ||
    ""
  ).trim();

  if (body.from_email && body.from_email.trim() && wsMeta?.org_id) {
    await c.env.DB.prepare(
      `INSERT INTO org_branding (org_id, brand_name, tagline, accent_color, invite_from_email, updated_at)
       VALUES (?, 'OpenDrive', 'Shared files for humans & AI', '#c84b11', ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET invite_from_email = excluded.invite_from_email, updated_at = excluded.updated_at`
    )
      .bind(wsMeta.org_id, resolvedFrom, now)
      .run();
  }

  if (body.send_email !== false) {
    const emailRes = await sendInviteEmail(c.env.EMAIL, {
      toEmail: email,
      toName: displayName,
      fromEmail: resolvedFrom,
      brandName: wsMeta?.brand_name || "OpenDrive",
      accentColor: wsMeta?.accent_color || "#c84b11",
      workspaceName: wsMeta?.ws_name || "Workspace",
      orgName: wsMeta?.org_name || "Team",
      role,
      invitedBy: auth.actor,
      inviteUrl,
    });
    emailSent = emailRes.sent;
    emailError = emailRes.error || null;
  }

  await recordAudit(c.env.DB, auth, "member.invite", null, userId, {
    email,
    role,
    email_sent: emailSent,
  });

  return c.json(
    {
      member: {
        id: membership.results[0].id,
        user_id: userId,
        email,
        display_name: displayName,
        role,
        created_at: now,
      },
      personal_key: personalKey,
      invite_url: inviteUrl,
      email_sent: emailSent,
      email_error: emailError,
      from_email: resolvedFrom,
    },
    201
  );
});

/**
 * PATCH /v1/members/:memberId — update a team member's role (admin only).
 */
memberRoutes.patch("/members/:memberId", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can change member roles." }, 403);
  }
  const body = await c.req.json<{ role?: ApiKeyRole }>();
  if (!body.role || !["read", "read_write", "admin"].includes(body.role)) {
    return c.json({ error: "bad_request", message: "Role must be read, read_write, or admin." }, 400);
  }
  const memberId = c.req.param("memberId");
  const db = c.env.DB;
  const member = await db.prepare(
    "SELECT u.email,m.user_id FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.id=? AND m.workspace_id=?"
  ).bind(memberId,auth.workspaceId).first<{email: string; user_id: string}>();
  if (!member) return c.json({ error: "not_found", message: "Member not found." }, 404);
  const [res] = await db.batch([
    db.prepare("UPDATE workspace_members SET role=? WHERE id=? AND workspace_id=?")
      .bind(body.role, memberId, auth.workspaceId),
    db.prepare(`UPDATE api_keys SET role=? WHERE workspace_id=? AND name=? AND revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM workspace_members WHERE id=?)`)
      .bind(body.role, auth.workspaceId, "user:" + member.email, memberId),
    db.prepare(`UPDATE pending_invites SET role=? WHERE workspace_id=? AND user_id=? AND accepted_at IS NULL
      AND EXISTS (SELECT 1 FROM workspace_members WHERE id=?)`)
      .bind(body.role,auth.workspaceId,member.user_id,memberId),
    cancelPendingMounts(db, auth.workspaceId, member.email),
    revokeMemberPasses(db, auth.workspaceId, member.email, new Date().toISOString()),
  ]);

  if (res.meta.changes === 0) {
    return c.json({ error: "not_found", message: "Member not found." }, 404);
  }
  await recordAudit(c.env.DB, auth, "member.role_update", null, memberId, { role: body.role });
  return c.json({ updated: true, member_id: memberId, role: body.role });
});

/**
 * DELETE /v1/members/:memberId — remove a member from the workspace and revoke their personal key.
 */
memberRoutes.delete("/members/:memberId", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can remove members." }, 403);
  }
  const memberId = c.req.param("memberId");
  const row = await c.env.DB.prepare(
    `SELECT m.id, u.email
     FROM workspace_members m
     JOIN users u ON u.id = m.user_id
     WHERE m.id = ? AND m.workspace_id = ?`
  )
    .bind(memberId, auth.workspaceId)
    .first<{ id: string; email: string }>();

  if (!row) return c.json({ error: "not_found", message: "Member not found." }, 404);

  const now = new Date().toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM pending_invites WHERE workspace_id=? AND accepted_at IS NULL
      AND user_id=(SELECT user_id FROM workspace_members WHERE id=?)`).bind(auth.workspaceId, memberId),
    cancelPendingMounts(c.env.DB, auth.workspaceId, row.email),
    revokeMemberPasses(c.env.DB, auth.workspaceId, row.email, now),
    c.env.DB.prepare("DELETE FROM workspace_members WHERE id = ?").bind(memberId),
    c.env.DB.prepare(
      "UPDATE api_keys SET revoked_at = ? WHERE workspace_id = ? AND name = ? AND revoked_at IS NULL"
    ).bind(now, auth.workspaceId, `user:${row.email}`),
  ]);

  await recordAudit(c.env.DB, auth, "member.remove", null, memberId, { email: row.email });
  return c.json({ removed: true, member_id: memberId });
});

/**
 * GET /v1/orgs — list the caller's own organization & its workspaces (admin only, tenant-scoped).
 */
memberRoutes.get("/orgs", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can view organization details." }, 403);
  }
  const orgs = await c.env.DB.prepare(
    `SELECT o.id, o.name, o.slug, o.created_at,
            (SELECT COUNT(*) FROM workspaces w WHERE w.org_id = o.id) AS workspace_count
     FROM organizations o
     WHERE o.id = (SELECT org_id FROM workspaces WHERE id = ?)
     ORDER BY o.created_at ASC`
  )
    .bind(auth.workspaceId)
    .all();

  const workspaces = await c.env.DB.prepare(
    `SELECT w.id, w.org_id, w.name, w.slug, w.default_drive_id, w.created_at
     FROM workspaces w
     WHERE w.org_id = (SELECT org_id FROM workspaces WHERE id = ?)
     ORDER BY w.created_at ASC`
  )
    .bind(auth.workspaceId)
    .all();

  return c.json({ organizations: orgs.results, workspaces: workspaces.results });
});

/**
 * POST /v1/orgs — create a new isolated organization + workspace + default drive + admin key (admin only).
 */
memberRoutes.post("/orgs", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can create new organizations." }, 403);
  }
  const body = await c.req.json<{
    org_name?: string;
    workspace_name?: string;
    drive_name?: string;
  }>();

  const orgName = (body.org_name || "").trim();
  if (!orgName) return c.json({ error: "bad_request", message: "org_name is required." }, 400);

  const wsName = (body.workspace_name || "Main Workspace").trim();
  const driveName = (body.drive_name || "Shared Files").trim();
  const now = new Date().toISOString();
  const orgId = `org_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const wsId = `ws_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const driveId = `drv_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const keyId = `key_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

  const { token, displayPrefix } = generateSecretToken("od_key");
  const keyHash = await sha256Hex(token);

  try {
    await c.env.DB.batch([
      c.env.DB.prepare("INSERT INTO organizations (id, name, slug, created_at) VALUES (?, ?, ?, ?)")
        .bind(orgId, orgName, slugify(orgName), now),
      c.env.DB.prepare(
        "INSERT INTO workspaces (id, org_id, name, slug, default_drive_id, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(wsId, orgId, wsName, slugify(wsName), driveId, now),
      c.env.DB.prepare(
        "INSERT INTO drives (id, workspace_id, name, slug, description, is_default, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)"
      ).bind(driveId, wsId, driveName, slugify(driveName), "Default shared drive", now),
      c.env.DB.prepare(
        "INSERT INTO api_keys (id, workspace_id, name, prefix, key_hash, role, created_at) VALUES (?, ?, ?, ?, ?, 'admin', ?)"
      ).bind(keyId, wsId, "org-admin", displayPrefix, keyHash, now),
    ]);
  } catch (err) {
    return c.json({ error: "conflict", message: "An organization with that name already exists.", detail: String(err) }, 409);
  }

  return c.json(
    {
      organization: { id: orgId, name: orgName, slug: slugify(orgName) },
      workspace: { id: wsId, name: wsName, slug: slugify(wsName) },
      api_key: { id: keyId, prefix: displayPrefix, secret: token, role: "admin" },
    },
    201
  );
});
