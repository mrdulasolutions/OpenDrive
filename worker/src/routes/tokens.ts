import { Hono } from "hono";
import { canAdmin, canWrite, generateSecretToken, sha256Hex } from "../auth";
import { normalizeFolderPrefix, type ApiKeyRole, type AuthContext, type SandboxAccess } from "../types";
import type { AppBindings, AppVariables } from "./helpers";
import { recordAudit, resolveDrive } from "./helpers";

export const tokenRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

const MIN_SANDBOX_TTL = 300; // 5 minutes
const MAX_SANDBOX_TTL = 43200; // 12 hours
const DEFAULT_SANDBOX_TTL = 3600; // 1 hour

// ---------------------------------------------------------------------------
// Workspace API Keys (/v1/keys)
// ---------------------------------------------------------------------------

tokenRoutes.get("/keys", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") {
    return c.json({ error: "forbidden", message: "Sandbox tokens cannot list workspace API keys." }, 403);
  }

  const rows = await c.env.DB.prepare(
    `SELECT id, workspace_id, name, prefix, role, created_at, last_used_at, revoked_at
     FROM api_keys
     WHERE workspace_id = ? AND (? OR id = ?)
     ORDER BY created_at DESC`
  )
    .bind(auth.workspaceId, Number(canAdmin(auth)), auth.tokenId)
    .all();

  return c.json({ keys: rows.results });
});

tokenRoutes.post("/keys", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Creating API keys requires an admin API key." }, 403);
  }

  const body = await c.req.json<{ name?: string; role?: ApiKeyRole }>();
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (/^user:/i.test(name)) return c.json({ error: "reserved_key_name", message: "Use a name without the user: prefix." }, 400);
  if (!name) {
    return c.json({ error: "bad_request", message: "Key name is required." }, 400);
  }
  const role: ApiKeyRole = body.role ?? "read_write";
  if (!["read", "read_write", "admin"].includes(role)) {
    return c.json({ error: "bad_request", message: "Role must be read, read_write, or admin." }, 400);
  }

  const id = `key_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const { token, displayPrefix } = generateSecretToken("od_key");
  const keyHash = await sha256Hex(token);
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    "INSERT INTO api_keys (id, workspace_id, name, prefix, key_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(id, auth.workspaceId, name, displayPrefix, keyHash, role, now)
    .run();

  await recordAudit(c.env.DB, auth, "api_key.create", null, id, { name, role });

  return c.json(
    {
      key: {
        id,
        workspace_id: auth.workspaceId,
        name,
        prefix: displayPrefix,
        role,
        created_at: now,
        secret: token,
      },
    },
    201
  );
});

tokenRoutes.delete("/keys/:keyId", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Revoking API keys requires an admin API key." }, 403);
  }

  const keyId = c.req.param("keyId");
  const now = new Date().toISOString();
  const [res] = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL")
      .bind(now, keyId, auth.workspaceId),
    revokeIssuedPasses(c.env.DB, auth.workspaceId, keyId, now),
  ]);

  if (res.meta.changes === 0) {
    return c.json({ error: "not_found", message: "API key not found or already revoked." }, 404);
  }

  await recordAudit(c.env.DB, auth, "api_key.revoke", null, keyId);
  return c.json({ revoked: true, key_id: keyId });
});

/**
 * POST /v1/keys/:keyId/rotate — atomically revokes the old key and mints a fresh replacement
 * with the same name and role (admin only).
 */
tokenRoutes.post("/keys/:keyId/rotate", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Rotating API keys requires an admin API key." }, 403);
  }

  const keyId = c.req.param("keyId");
  const existing = await c.env.DB.prepare(
    "SELECT id, name, role, revoked_at FROM api_keys WHERE id = ? AND workspace_id = ?"
  )
    .bind(keyId, auth.workspaceId)
    .first<{ id: string; name: string; role: ApiKeyRole; revoked_at: string | null }>();

  if (!existing || existing.revoked_at) {
    return c.json({ error: "not_found", message: "Active API key not found." }, 404);
  }

  const newId = `key_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const { token, displayPrefix } = generateSecretToken("od_key");
  const keyHash = await sha256Hex(token);
  const now = new Date().toISOString();

  const [created] = await c.env.DB.batch<{role: ApiKeyRole}>([
    c.env.DB.prepare(
      `INSERT INTO api_keys (id,workspace_id,name,prefix,key_hash,role,created_at)
       SELECT ?,workspace_id,name,?,?,role,? FROM api_keys
       WHERE id=? AND workspace_id=? AND revoked_at IS NULL RETURNING role`
    ).bind(newId, displayPrefix, keyHash, now, existing.id, auth.workspaceId),
    c.env.DB.prepare("UPDATE api_keys SET revoked_at=? WHERE id=? AND revoked_at IS NULL").bind(now, existing.id),
    revokeIssuedPasses(c.env.DB, auth.workspaceId, existing.id, now),
  ]);
  const role = created.results[0]?.role;
  if (!role) return c.json({ error: "not_found", message: "Active API key not found." }, 404);

  await recordAudit(c.env.DB, auth, "api_key.rotate", null, newId, {
    replaced_key_id: existing.id,
    name: existing.name,
    role,
  });

  return c.json(
    {
      rotated: true,
      replaced_key_id: existing.id,
      replaced_current_session: auth.tokenId === existing.id,
      key: {
        id: newId,
        workspace_id: auth.workspaceId,
        name: existing.name,
        prefix: displayPrefix,
        role,
        created_at: now,
        secret: token,
      },
    },
    201
  );
});

/**
 * POST /v1/drives/:driveId/lockdown — instantly revokes all active sandbox tokens on one drive.
 */
tokenRoutes.post("/drives/:driveId/lockdown", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Locking down a drive requires an admin API key." }, 403);
  }

  const drive = await resolveDrive(c.env.DB, auth.workspaceId, c.req.param("driveId"));
  if (!drive) {
    return c.json({ error: "not_found", message: "Drive not found." }, 404);
  }

  const now = new Date().toISOString();
  const [res] = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE sandbox_tokens SET revoked_at = ? WHERE workspace_id = ? AND drive_id = ? AND revoked_at IS NULL")
      .bind(now, auth.workspaceId, drive.id),
    c.env.DB.prepare("DELETE FROM finder_requests WHERE workspace_id=? AND drive_id=? AND state='pending'")
      .bind(auth.workspaceId, drive.id),
  ]);

  await recordAudit(c.env.DB, auth, "drive.lockdown", drive.id, drive.id, {
    revoked_sandbox_tokens: res.meta.changes ?? 0,
  });

  return c.json({
    locked_down: true,
    drive_id: drive.id,
    drive_name: drive.name,
    revoked_sandbox_tokens: res.meta.changes ?? 0,
  });
});

/**
 * POST /v1/security/lockdown — emergency workspace re-secure:
 * Revokes ALL active API keys and ALL sandbox tokens in this workspace,
 * optionally rotates Tailscale proxy secret, and issues a single fresh admin key
 * so the caller stays signed in while locking out every previously issued credential.
 */
tokenRoutes.post("/security/lockdown", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Emergency workspace lockdown requires an admin API key." }, 403);
  }

  const now = new Date().toISOString();
  const newKeyId = `key_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const { token, displayPrefix } = generateSecretToken("od_key");
  const keyHash = await sha256Hex(token);

  const [revokedKeys, revokedSbx] = await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE api_keys SET revoked_at = ? WHERE workspace_id = ? AND revoked_at IS NULL"
    ).bind(now, auth.workspaceId),
    c.env.DB.prepare(
      "UPDATE sandbox_tokens SET revoked_at = ? WHERE workspace_id = ? AND revoked_at IS NULL"
    ).bind(now, auth.workspaceId),
    c.env.DB.prepare(
      "INSERT INTO api_keys (id, workspace_id, name, prefix, key_hash, role, created_at) VALUES (?, ?, ?, ?, ?, 'admin', ?)"
    ).bind(newKeyId, auth.workspaceId, "emergency-admin", displayPrefix, keyHash, now),
  ]);

  // Also rotate Tailscale proxy secret if currently configured
  let rotatedProxySecret: string | null = null;
  const ws = await c.env.DB.prepare("SELECT org_id FROM workspaces WHERE id = ?")
    .bind(auth.workspaceId)
    .first<{ org_id: string }>();
  if (ws) {
    const netRow = await c.env.DB.prepare(
      "SELECT tailscale_proxy_secret_hash FROM network_auth_settings WHERE org_id = ?"
    )
      .bind(ws.org_id)
      .first<{ tailscale_proxy_secret_hash: string }>();
    if (netRow?.tailscale_proxy_secret_hash) {
      const raw = new Uint8Array(24);
      crypto.getRandomValues(raw);
      rotatedProxySecret =
        "od_tsproxy_" +
        Array.from(raw)
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
      const nextHash = await sha256Hex(rotatedProxySecret);
      await c.env.DB.prepare(
        "UPDATE network_auth_settings SET tailscale_proxy_secret_hash = ?, updated_at = ? WHERE org_id = ?"
      )
        .bind(nextHash, now, ws.org_id)
        .run();
    }
  }

  await recordAudit(c.env.DB, auth, "workspace.lockdown", null, newKeyId, {
    revoked_api_keys: revokedKeys.meta.changes ?? 0,
    revoked_sandbox_tokens: revokedSbx.meta.changes ?? 0,
    rotated_tailscale_proxy_secret: Boolean(rotatedProxySecret),
  });

  return c.json(
    {
      locked_down: true,
      revoked_api_keys: revokedKeys.meta.changes ?? 0,
      revoked_sandbox_tokens: revokedSbx.meta.changes ?? 0,
      rotated_tailscale_proxy_secret: rotatedProxySecret,
      new_admin_key: {
        id: newKeyId,
        name: "emergency-admin",
        prefix: displayPrefix,
        role: "admin",
        created_at: now,
        secret: token,
      },
    },
    201
  );
});

// ---------------------------------------------------------------------------
// Scoped AI and sandbox passes (/v1/sandbox-tokens)
// ---------------------------------------------------------------------------

function revokeIssuedPasses(db: D1Database, workspace: string, keyId: string, now: string) {
  return db.prepare(`UPDATE sandbox_tokens SET revoked_at=? WHERE workspace_id=? AND revoked_at IS NULL
     AND id IN (SELECT token_id FROM sandbox_issuers WHERE key_id=?)`).bind(now, workspace, keyId);
}

// Display names are not unique. Only trust a key ID, or the authenticated
// SSO identity for passes issued through the network login.
const managedPass = `workspace_id = ? AND (
  ? OR id IN (SELECT token_id FROM sandbox_issuers WHERE key_id = ?)
    OR (? AND created_by = ?)
)`;
function managementScope(auth: AuthContext) {
  return [auth.workspaceId, Number(canAdmin(auth)), auth.tokenId, Number(auth.tokenId.startsWith("sso_")), auth.actor];
}

tokenRoutes.get("/sandbox-tokens", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") {
    return c.json({ error: "forbidden", message: "Sandbox tokens cannot list other sandbox tokens." }, 403);
  }

  const rows = await c.env.DB.prepare(
    `SELECT id, workspace_id, drive_id, folder_prefix, name, prefix, access, ttl_seconds,
            NULLIF(expires_at, '') AS expires_at, created_by, created_at, last_used_at, revoked_at
     FROM sandbox_tokens
     WHERE ${managedPass}
     ORDER BY created_at DESC`
  )
    .bind(...managementScope(auth))
    .all();

  return c.json({ sandbox_tokens: rows.results });
});

tokenRoutes.post("/sandbox-tokens", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") {
    return c.json({ error: "forbidden", message: "Sandbox tokens cannot mint new sandbox tokens." }, 403);
  }

  const body = await c.req.json<{
    drive_id?: string;
    folder_prefix?: string;
    name?: string;
    access?: SandboxAccess;
    ttl_seconds?: number;
    no_expiry?: boolean;
  }>();

  if (!body || typeof body !== "object" || Array.isArray(body) ||
      (body.drive_id !== undefined && (typeof body.drive_id !== "string" || !body.drive_id.trim())) ||
      (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 256)) ||
      (body.folder_prefix !== undefined && typeof body.folder_prefix !== "string")) {
    return c.json({ error: "bad_request", message: "Check the drive, name and folder for this pass." }, 400);
  }
  const access: SandboxAccess = body.access ?? "read";
  if (!["read", "read_write"].includes(access)) {
    return c.json({ error: "bad_request", message: "access must be 'read' or 'read_write'." }, 400);
  }
  if (access === "read_write" && !canWrite(auth)) {
    return c.json({ error: "forbidden", message: "Read-only API key cannot mint read_write sandbox tokens." }, 403);
  }

  const unlimited = body.no_expiry === true;
  if ((body.no_expiry !== undefined && typeof body.no_expiry !== "boolean") ||
      (unlimited && body.ttl_seconds !== undefined)) {
    return c.json({ error: "bad_request", message: "Use no_expiry: true without ttl_seconds." }, 400);
  }
  const sso = auth.tokenId.startsWith("sso_");
  if (unlimited && sso) {
    return c.json({ error: "forbidden", message: "Sign in with a passkey or workspace key for unlimited access." }, 403);
  }
  const ttl = unlimited ? 0 : (body.ttl_seconds ?? DEFAULT_SANDBOX_TTL);
  if (!unlimited && (!Number.isInteger(ttl) || ttl < MIN_SANDBOX_TTL || ttl > MAX_SANDBOX_TTL)) {
    return c.json(
      {
        error: "bad_request",
        message: `ttl_seconds must be an integer between ${MIN_SANDBOX_TTL} (5m) and ${MAX_SANDBOX_TTL} (12h).`,
      },
      400
    );
  }

  const drive = await resolveDrive(c.env.DB, auth.workspaceId, body.drive_id || "default");
  if (!drive) {
    return c.json({ error: "not_found", message: "Target drive not found." }, 404);
  }

  let folderPrefix = "";
  try {
    folderPrefix = normalizeFolderPrefix(body.folder_prefix?.trim());
    if (body.folder_prefix?.trim() && !folderPrefix) {
      return c.json({ error: "bad_request", message: "Enter a folder name or leave it blank for the whole drive." }, 400);
    }
  } catch (err) {
    return c.json({ error: "bad_request", message: String(err) }, 400);
  }

  const id = `sbx_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const { token, displayPrefix } = generateSecretToken("od_sbx");
  const tokenHash = await sha256Hex(token);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = unlimited ? "" : new Date(nowMs + ttl * 1000).toISOString();
  const name = (body.name || `sandbox-${drive.slug}`).trim();

  const insert = c.env.DB.prepare(
    `INSERT INTO sandbox_tokens
     (id, workspace_id, drive_id, folder_prefix, name, prefix, token_hash, access, ttl_seconds, expires_at, created_by, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ? OR EXISTS (SELECT 1 FROM api_keys WHERE id=? AND workspace_id=? AND revoked_at IS NULL AND role=?)`
  )
    .bind(
      id,
      auth.workspaceId,
      drive.id,
      folderPrefix,
      name,
      displayPrefix,
      tokenHash,
      access,
      ttl,
      expiresIso,
      auth.actor,
      nowIso,
      Number(sso), auth.tokenId, auth.workspaceId, auth.role
    );
  if (sso) {
    await insert.run();
  } else {
    const [saved] = await c.env.DB.batch([
      insert,
      c.env.DB.prepare("INSERT INTO sandbox_issuers (token_id,key_id) SELECT id, ? FROM sandbox_tokens WHERE id=?").bind(auth.tokenId, id),
    ]);
    if (saved.meta.changes !== 1) {
      return c.json({ error: "forbidden", message: "Your access changed. Sign in again." }, 403);
    }
  }

  await recordAudit(c.env.DB, auth, "sandbox_token.create", drive.id, id, {
    name,
    folder_prefix: folderPrefix,
    access,
    ttl_seconds: ttl,
  });

  return c.json(
    {
      sandbox_token: {
        id,
        workspace_id: auth.workspaceId,
        drive_id: drive.id,
        drive_name: drive.name,
        folder_prefix: folderPrefix,
        name,
        prefix: displayPrefix,
        access,
        ttl_seconds: ttl,
        expires_at: expiresIso || null,
        created_at: nowIso,
        token,
        protected_files_enforced: true,
      },
    },
    201
  );
});

tokenRoutes.delete("/sandbox-tokens/:tokenId", async (c) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key") {
    return c.json({ error: "forbidden", message: "Sandbox tokens cannot revoke tokens." }, 403);
  }

  const tokenId = c.req.param("tokenId");
  const now = new Date().toISOString();
  const res = await c.env.DB.prepare(
    `UPDATE sandbox_tokens SET revoked_at = ? WHERE id = ? AND ${managedPass} AND revoked_at IS NULL`
  )
    .bind(now, tokenId, ...managementScope(auth))
    .run();

  if (res.meta.changes === 0) {
    return c.json({ error: "not_found", message: "Sandbox token not found or already revoked." }, 404);
  }

  await recordAudit(c.env.DB, auth, "sandbox_token.revoke", null, tokenId);
  return c.json({ revoked: true, token_id: tokenId });
});
