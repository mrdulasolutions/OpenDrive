import { Hono } from "hono";
import { canAdmin, sha256Hex } from "../auth";
import {
  validateCfTeamDomain,
  validateHttpsIssuer,
  type NetworkAuthSettingsRow,
} from "../network-auth";
import type { AppBindings, AppVariables } from "./helpers";
import { recordAudit } from "./helpers";

export const networkRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

async function getOrgId(db: D1Database, workspaceId: string): Promise<string | null> {
  const ws = await db
    .prepare("SELECT org_id FROM workspaces WHERE id = ?")
    .bind(workspaceId)
    .first<{ org_id: string }>();
  return ws?.org_id ?? null;
}

function decodeJwtEmailHint(jwt: string): string | null {
  try {
    const parts = jwt.split(".");
    if (parts.length !== 3) return null;
    const part = parts[1];
    const pad = part.length % 4 === 0 ? "" : "=".repeat(4 - (part.length % 4));
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/") + pad;
    const decoded = JSON.parse(atob(b64)) as Record<string, unknown>;
    return typeof decoded.email === "string" && decoded.email ? decoded.email : null;
  } catch {
    return null;
  }
}

/**
 * GET /v1/network-auth/detect — KISS auto-detect of Cloudflare Access / Tailscale headers
 * (payload email decoded strictly as a UI display hint, never for authentication).
 */
networkRoutes.get("/network-auth/detect", (c) => {
  const cfJwt = c.req.header("Cf-Access-Jwt-Assertion") || "";
  const cfEmail = cfJwt ? decodeJwtEmailHint(cfJwt) : null;
  const tsLogin = (c.req.header("Tailscale-User-Login") || "").trim() || null;

  const url = new URL(c.req.url);
  const hostname = url.hostname.toLowerCase();
  const isLocal =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.endsWith(".local");

  return c.json({
    cf_access_header_present: Boolean(cfJwt),
    cf_access_email: cfEmail,
    tailscale_header_present: Boolean(tsLogin),
    tailscale_login: tsLogin,
    host: url.host,
    is_local: isLocal,
  });
});

/**
 * GET /v1/network-auth — read Cloudflare Zero Trust & Tailscale configuration (admin only).
 */
networkRoutes.get("/network-auth", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can view Zero Trust settings." }, 403);
  }

  const orgId = await getOrgId(c.env.DB, auth.workspaceId);
  if (!orgId) return c.json({ error: "not_found", message: "Org not found." }, 404);

  const row = await c.env.DB.prepare("SELECT * FROM network_auth_settings WHERE org_id = ?")
    .bind(orgId)
    .first<NetworkAuthSettingsRow>();

  return c.json({
    network_auth: {
      cf_access_enabled: row ? row.cf_access_enabled === 1 : false,
      cf_access_team_domain: row?.cf_access_team_domain || "",
      cf_access_aud: row?.cf_access_aud || "",
      cf_access_default_role: row?.cf_access_default_role || "read",
      cf_access_auto_provision: row ? row.cf_access_auto_provision === 1 : false,
      tailscale_enabled: row ? row.tailscale_enabled === 1 : false,
      tailscale_mode: row?.tailscale_mode || "oidc",
      tailscale_tailnet: row?.tailscale_tailnet || "",
      tailscale_oidc_issuer: row?.tailscale_oidc_issuer || "",
      tailscale_oidc_aud: row?.tailscale_oidc_aud || "",
      tailscale_has_proxy_secret: Boolean(row?.tailscale_proxy_secret_hash),
      tailscale_default_role: row?.tailscale_default_role || "read",
      tailscale_auto_provision: row ? row.tailscale_auto_provision === 1 : false,
    },
  });
});

/**
 * PUT /v1/network-auth — update Cloudflare Access & Tailscale settings (admin only).
 */
networkRoutes.put("/network-auth", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only admins can update Zero Trust settings." }, 403);
  }

  const orgId = await getOrgId(c.env.DB, auth.workspaceId);
  if (!orgId) return c.json({ error: "not_found", message: "Org not found." }, 404);

  const body = await c.req.json<{
    cf_access_enabled?: boolean;
    cf_access_team_domain?: string;
    cf_access_aud?: string;
    cf_access_default_role?: "read" | "read_write";
    cf_access_auto_provision?: boolean;
    tailscale_enabled?: boolean;
    tailscale_mode?: "oidc" | "proxy_secret";
    tailscale_tailnet?: string;
    tailscale_oidc_issuer?: string;
    tailscale_oidc_aud?: string;
    tailscale_rotate_proxy_secret?: boolean;
    tailscale_default_role?: "read" | "read_write";
    tailscale_auto_provision?: boolean;
  }>();

  const existing = await c.env.DB.prepare("SELECT * FROM network_auth_settings WHERE org_id = ?")
    .bind(orgId)
    .first<NetworkAuthSettingsRow>();

  const cfRole = body.cf_access_default_role ?? existing?.cf_access_default_role ?? "read";
  const tsRole = body.tailscale_default_role ?? existing?.tailscale_default_role ?? "read";
  const tsMode = body.tailscale_mode ?? existing?.tailscale_mode ?? "oidc";

  if (!["read", "read_write"].includes(cfRole) || !["read", "read_write"].includes(tsRole)) {
    return c.json({ error: "bad_request", message: "Auto-provision role must be read or read_write (never admin)." }, 400);
  }

  const rawCfDomain = body.cf_access_team_domain ?? existing?.cf_access_team_domain ?? "";
  const cfDomain = validateCfTeamDomain(rawCfDomain);
  if (cfDomain === null) {
    return c.json(
      { error: "bad_request", message: "Cloudflare team domain must end with .cloudflareaccess.com." },
      400
    );
  }

  const rawTsIssuer = body.tailscale_oidc_issuer ?? existing?.tailscale_oidc_issuer ?? "";
  const tsIssuer = validateHttpsIssuer(rawTsIssuer);
  if (tsIssuer === null) {
    return c.json(
      { error: "bad_request", message: "Tailscale OIDC issuer must be a public https:// URL." },
      400
    );
  }

  let proxySecretHash = existing?.tailscale_proxy_secret_hash || "";
  let newProxySecret: string | null = null;
  if (body.tailscale_rotate_proxy_secret || (tsMode === "proxy_secret" && !proxySecretHash && body.tailscale_enabled)) {
    const raw = new Uint8Array(24);
    crypto.getRandomValues(raw);
    newProxySecret =
      "od_tsproxy_" +
      Array.from(raw)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    proxySecretHash = await sha256Hex(newProxySecret);
  }

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO network_auth_settings (
       org_id, cf_access_enabled, cf_access_team_domain, cf_access_aud, cf_access_default_role, cf_access_auto_provision,
       tailscale_enabled, tailscale_mode, tailscale_tailnet, tailscale_oidc_issuer, tailscale_oidc_aud,
       tailscale_proxy_secret_hash, tailscale_default_role, tailscale_auto_provision, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(org_id) DO UPDATE SET
       cf_access_enabled = excluded.cf_access_enabled,
       cf_access_team_domain = excluded.cf_access_team_domain,
       cf_access_aud = excluded.cf_access_aud,
       cf_access_default_role = excluded.cf_access_default_role,
       cf_access_auto_provision = excluded.cf_access_auto_provision,
       tailscale_enabled = excluded.tailscale_enabled,
       tailscale_mode = excluded.tailscale_mode,
       tailscale_tailnet = excluded.tailscale_tailnet,
       tailscale_oidc_issuer = excluded.tailscale_oidc_issuer,
       tailscale_oidc_aud = excluded.tailscale_oidc_aud,
       tailscale_proxy_secret_hash = excluded.tailscale_proxy_secret_hash,
       tailscale_default_role = excluded.tailscale_default_role,
       tailscale_auto_provision = excluded.tailscale_auto_provision,
       updated_at = excluded.updated_at`
  )
    .bind(
      orgId,
      (body.cf_access_enabled ?? (existing?.cf_access_enabled === 1)) ? 1 : 0,
      cfDomain,
      (body.cf_access_aud ?? existing?.cf_access_aud ?? "").trim(),
      cfRole,
      (body.cf_access_auto_provision ?? (existing?.cf_access_auto_provision === 1)) ? 1 : 0,
      (body.tailscale_enabled ?? (existing?.tailscale_enabled === 1)) ? 1 : 0,
      tsMode,
      (body.tailscale_tailnet ?? existing?.tailscale_tailnet ?? "").trim(),
      tsIssuer,
      (body.tailscale_oidc_aud ?? existing?.tailscale_oidc_aud ?? "").trim(),
      proxySecretHash,
      tsRole,
      (body.tailscale_auto_provision ?? (existing?.tailscale_auto_provision === 1)) ? 1 : 0,
      now
    )
    .run();

  await recordAudit(c.env.DB, auth, "network_auth.update", null, orgId, {
    cf_access_enabled: Boolean(body.cf_access_enabled ?? existing?.cf_access_enabled),
    tailscale_enabled: Boolean(body.tailscale_enabled ?? existing?.tailscale_enabled),
    tailscale_mode: tsMode,
  });

  return c.json({
    saved: true,
    generated_proxy_secret: newProxySecret,
  });
});
