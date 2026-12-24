import { Hono } from "hono";
import { canAdmin } from "../auth";
import type { AppBindings, AppVariables } from "./helpers";

export const publicBrandingRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();
export const authedBrandingRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

const DEFAULT_BRANDING = {
  brand_name: "OpenDrive",
  tagline: "Shared files for humans & AI",
  accent_color: "#c84b11",
  has_logo: false,
  logo_url: null as string | null,
};

const ALLOWED_LOGO_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/svg+xml",
]);
const MAX_LOGO_BYTES = 2 * 1024 * 1024; // 2 MB
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

interface BrandingRow {
  org_id: string;
  brand_name: string;
  tagline: string;
  accent_color: string;
  logo_r2_key: string | null;
  logo_content_type: string | null;
  updated_at: string;
}

async function getPrimaryOrgId(db: D1Database, workspaceId?: string): Promise<string | null> {
  if (workspaceId) {
    const ws = await db
      .prepare("SELECT org_id FROM workspaces WHERE id = ?")
      .bind(workspaceId)
      .first<{ org_id: string }>();
    if (ws) return ws.org_id;
  }
  const org = await db
    .prepare("SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1")
    .first<{ id: string }>();
  return org?.id ?? null;
}

function formatBranding(row: BrandingRow | null) {
  if (!row) return DEFAULT_BRANDING;
  return {
    brand_name: row.brand_name || DEFAULT_BRANDING.brand_name,
    tagline: row.tagline || DEFAULT_BRANDING.tagline,
    accent_color: row.accent_color || DEFAULT_BRANDING.accent_color,
    has_logo: Boolean(row.logo_r2_key),
    logo_url: row.logo_r2_key
      ? `/v1/branding/logo?org=${encodeURIComponent(row.org_id)}&v=${encodeURIComponent(row.updated_at)}`
      : null,
  };
}

/**
 * GET /v1/branding — public white-label settings so the login/setup screen renders custom branding.
 * Optionally accepts ?org=<org_id> for multi-org deployments.
 */
publicBrandingRoutes.get("/branding", async (c) => {
  try {
    const requestedOrg = c.req.query("org");
    const row = requestedOrg
      ? await c.env.DB.prepare("SELECT * FROM org_branding WHERE org_id = ?")
          .bind(requestedOrg)
          .first<BrandingRow>()
      : await c.env.DB.prepare(
          `SELECT b.* FROM org_branding b
           JOIN organizations o ON o.id = b.org_id
           ORDER BY o.created_at ASC LIMIT 1`
        ).first<BrandingRow>();
    return c.json({ branding: formatBranding(row) });
  } catch {
    return c.json({ branding: DEFAULT_BRANDING });
  }
});

/**
 * GET /v1/branding/current — returns branding strictly scoped to the authenticated workspace's org.
 */
authedBrandingRoutes.get("/branding/current", async (c) => {
  const auth = c.get("auth");
  const orgId = await getPrimaryOrgId(c.env.DB, auth.workspaceId);
  if (!orgId) return c.json({ branding: DEFAULT_BRANDING });
  const row = await c.env.DB.prepare("SELECT * FROM org_branding WHERE org_id = ?")
    .bind(orgId)
    .first<BrandingRow>();
  return c.json({ branding: formatBranding(row) });
});

/**
 * GET /v1/branding/logo — serves the uploaded white-label logo safely from R2.
 * Supports ?org=<org_id> for multi-org isolation.
 */
publicBrandingRoutes.get("/branding/logo", async (c) => {
  const requestedOrg = c.req.query("org");
  const row = requestedOrg
    ? await c.env.DB.prepare(
        "SELECT logo_r2_key, logo_content_type FROM org_branding WHERE org_id = ? AND logo_r2_key IS NOT NULL"
      )
        .bind(requestedOrg)
        .first<{ logo_r2_key: string; logo_content_type: string | null }>()
    : await c.env.DB.prepare(
        `SELECT b.logo_r2_key, b.logo_content_type FROM org_branding b
         JOIN organizations o ON o.id = b.org_id
         WHERE b.logo_r2_key IS NOT NULL
         ORDER BY o.created_at ASC LIMIT 1`
      ).first<{ logo_r2_key: string; logo_content_type: string | null }>();

  if (!row?.logo_r2_key) {
    return c.json({ error: "not_found", message: "No custom logo uploaded." }, 404);
  }
  const obj = await c.env.BLOBS.get(row.logo_r2_key);
  if (!obj) {
    return c.json({ error: "not_found", message: "Logo blob not found." }, 404);
  }

  const contentType = row.logo_content_type || "image/png";
  const headers = new Headers();
  headers.set("Content-Type", contentType);
  headers.set("Cache-Control", "public, max-age=300");
  // Prevent any embedded scripts in uploaded SVGs from executing
  if (contentType === "image/svg+xml") {
    headers.set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    headers.set("X-Content-Type-Options", "nosniff");
  }
  return new Response(obj.body, { status: 200, headers });
});

/**
 * PUT /v1/branding — update white-label app name, tagline, and accent color (admin only).
 */
authedBrandingRoutes.put("/branding", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only workspace admins can update branding." }, 403);
  }

  const orgId = await getPrimaryOrgId(c.env.DB, auth.workspaceId);
  if (!orgId) return c.json({ error: "not_found", message: "Organization not found." }, 404);

  const body = await c.req.json<{
    brand_name?: string;
    tagline?: string;
    accent_color?: string;
  }>();

  const existing = await c.env.DB.prepare("SELECT * FROM org_branding WHERE org_id = ?")
    .bind(orgId)
    .first<BrandingRow>();

  const brandName = (body.brand_name ?? existing?.brand_name ?? DEFAULT_BRANDING.brand_name).trim().slice(0, 48);
  const tagline = (body.tagline ?? existing?.tagline ?? DEFAULT_BRANDING.tagline).trim().slice(0, 96);
  const accentColor = (body.accent_color ?? existing?.accent_color ?? DEFAULT_BRANDING.accent_color).trim();

  if (!HEX_COLOR_RE.test(accentColor)) {
    return c.json({ error: "bad_request", message: "accent_color must be a 6-digit hex color like #c84b11." }, 400);
  }

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO org_branding (org_id, brand_name, tagline, accent_color, logo_r2_key, logo_content_type, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(org_id) DO UPDATE SET
       brand_name = excluded.brand_name,
       tagline = excluded.tagline,
       accent_color = excluded.accent_color,
       updated_at = excluded.updated_at`
  )
    .bind(
      orgId,
      brandName || DEFAULT_BRANDING.brand_name,
      tagline,
      accentColor,
      existing?.logo_r2_key ?? null,
      existing?.logo_content_type ?? null,
      now
    )
    .run();

  return c.json({
    branding: {
      brand_name: brandName || DEFAULT_BRANDING.brand_name,
      tagline,
      accent_color: accentColor,
      has_logo: Boolean(existing?.logo_r2_key),
      logo_url: existing?.logo_r2_key
        ? `/v1/branding/logo?org=${encodeURIComponent(orgId)}&v=${encodeURIComponent(now)}`
        : null,
    },
  });
});

/**
 * POST /v1/branding/logo — upload custom PNG, JPEG, WebP, or SVG logo (up to 2 MB, admin only).
 */
authedBrandingRoutes.post("/branding/logo", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only workspace admins can upload a logo." }, 403);
  }

  const contentType = (c.req.header("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (!ALLOWED_LOGO_TYPES.has(contentType)) {
    return c.json(
      { error: "bad_request", message: "Logo must be PNG, JPEG, WebP, or SVG." },
      400
    );
  }

  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_LOGO_BYTES) {
    return c.json(
      { error: "bad_request", message: "Logo must be between 1 byte and 2 MB." },
      400
    );
  }

  // Reject dangerous SVG constructs (scripts, event handlers, foreignObject, embedded objects, javascript/data URIs)
  if (contentType === "image/svg+xml") {
    const svgText = new TextDecoder().decode(bytes);
    if (
      /<script\b|<foreignObject\b|<iframe\b|<embed\b|<object\b|\bon[a-z]+\s*=|javascript:|data:text\/html/i.test(
        svgText
      )
    ) {
      return c.json(
        { error: "bad_request", message: "SVG logos cannot contain scripts, embedded objects, or inline event handlers." },
        400
      );
    }
  }

  const orgId = await getPrimaryOrgId(c.env.DB, auth.workspaceId);
  if (!orgId) return c.json({ error: "not_found", message: "Organization not found." }, 404);

  const existing = await c.env.DB.prepare("SELECT * FROM org_branding WHERE org_id = ?")
    .bind(orgId)
    .first<BrandingRow>();

  const r2Key = `branding/${orgId}/logo-${Date.now()}`;
  await c.env.BLOBS.put(r2Key, bytes, { httpMetadata: { contentType } });
  if (existing?.logo_r2_key) {
    await c.env.BLOBS.delete(existing.logo_r2_key);
  }

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO org_branding (org_id, brand_name, tagline, accent_color, logo_r2_key, logo_content_type, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(org_id) DO UPDATE SET
       logo_r2_key = excluded.logo_r2_key,
       logo_content_type = excluded.logo_content_type,
       updated_at = excluded.updated_at`
  )
    .bind(
      orgId,
      existing?.brand_name ?? DEFAULT_BRANDING.brand_name,
      existing?.tagline ?? DEFAULT_BRANDING.tagline,
      existing?.accent_color ?? DEFAULT_BRANDING.accent_color,
      r2Key,
      contentType,
      now
    )
    .run();

  return c.json({
    branding: {
      brand_name: existing?.brand_name ?? DEFAULT_BRANDING.brand_name,
      tagline: existing?.tagline ?? DEFAULT_BRANDING.tagline,
      accent_color: existing?.accent_color ?? DEFAULT_BRANDING.accent_color,
      has_logo: true,
      logo_url: `/v1/branding/logo?org=${encodeURIComponent(orgId)}&v=${encodeURIComponent(now)}`,
    },
  });
});

/**
 * DELETE /v1/branding/logo — removes custom logo and restores default brand mark.
 */
authedBrandingRoutes.delete("/branding/logo", async (c) => {
  const auth = c.get("auth");
  if (!canAdmin(auth)) {
    return c.json({ error: "forbidden", message: "Only workspace admins can remove the logo." }, 403);
  }
  const orgId = await getPrimaryOrgId(c.env.DB, auth.workspaceId);
  if (!orgId) return c.json({ error: "not_found", message: "Organization not found." }, 404);

  const existing = await c.env.DB.prepare("SELECT logo_r2_key FROM org_branding WHERE org_id = ?")
    .bind(orgId)
    .first<{ logo_r2_key: string | null }>();

  if (existing?.logo_r2_key) {
    await c.env.BLOBS.delete(existing.logo_r2_key);
  }

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    "UPDATE org_branding SET logo_r2_key = NULL, logo_content_type = NULL, updated_at = ? WHERE org_id = ?"
  )
    .bind(now, orgId)
    .run();

  return c.json({ removed: true });
});
