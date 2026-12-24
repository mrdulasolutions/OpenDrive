import { constantTimeEqualHex, sha256Hex } from "./auth";
import type { ApiKeyRole, AuthContext } from "./types";

export interface NetworkAuthSettingsRow {
  org_id: string;
  cf_access_enabled: number;
  cf_access_team_domain: string;
  cf_access_aud: string;
  cf_access_default_role: "read" | "read_write";
  cf_access_auto_provision: number;
  tailscale_enabled: number;
  tailscale_mode: "oidc" | "proxy_secret";
  tailscale_tailnet: string;
  tailscale_oidc_issuer: string;
  tailscale_oidc_aud: string;
  tailscale_proxy_secret_hash: string;
  tailscale_default_role: "read" | "read_write";
  tailscale_auto_provision: number;
  updated_at: string;
}

interface JwkKey {
  kid?: string;
  kty: string;
  alg?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
}

interface JwksCacheEntry {
  keys: JwkKey[];
  expiresAt: number;
}

// Short-lived per-isolate JWKS cache (5 minutes)
const jwksCache = new Map<string, JwksCacheEntry>();

function base64UrlToUint8Array(input: string): Uint8Array {
  const pad = input.length % 4 === 0 ? "" : "=".repeat(4 - (input.length % 4));
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function decodeJwtPart<T>(part: string): T | null {
  try {
    const bytes = base64UrlToUint8Array(part);
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

async function fetchJwks(jwksUrl: string): Promise<JwkKey[]> {
  const cached = jwksCache.get(jwksUrl);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.keys;
  }
  const resp = await fetch(jwksUrl, { headers: { Accept: "application/json" } });
  if (!resp.ok) {
    throw new Error(`Failed to fetch JWKS (${resp.status})`);
  }
  const data = (await resp.json()) as { keys?: JwkKey[] };
  const keys = data.keys || [];
  jwksCache.set(jwksUrl, { keys, expiresAt: Date.now() + 5 * 60_000 });
  return keys;
}

const CF_TEAM_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/i;
const PRIVATE_OR_IP_HOST_RE =
  /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?|\d+\.\d+\.\d+\.\d+)$/i;

export function validateCfTeamDomain(raw: string): string | null {
  const cleaned = raw.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  if (!cleaned) return "";
  return CF_TEAM_DOMAIN_RE.test(cleaned) ? cleaned : null;
}

export function validateHttpsIssuer(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    if (PRIVATE_OR_IP_HOST_RE.test(u.hostname)) return null;
    return `${u.origin}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return null;
  }
}

/**
 * Cryptographically verifies an RS256, ES256, or ES384 JWT against a JWKS endpoint
 * using the Web Crypto API with strict algorithm pinning (rejects alg:none & HS*).
 */
export async function verifyJwtWithJwks(
  jwt: string,
  opts: { jwksUrl: string; expectedIssuer?: string; expectedAudience?: string }
): Promise<Record<string, unknown> | null> {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;

  const header = decodeJwtPart<{ alg?: string; kid?: string }>(parts[0]);
  const payload = decodeJwtPart<Record<string, unknown>>(parts[1]);
  if (!header || !payload) return null;

  const alg = String(header.alg || "");
  if (alg !== "RS256" && alg !== "ES256" && alg !== "ES384") {
    return null;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp < nowSec - 30) return null;
  if (typeof payload.nbf === "number" && payload.nbf > nowSec + 30) return null;

  if (opts.expectedIssuer) {
    const cleanExpected = opts.expectedIssuer.replace(/\/+$/, "");
    const cleanIss = String(payload.iss || "").replace(/\/+$/, "");
    if (cleanIss !== cleanExpected) return null;
  }

  if (opts.expectedAudience) {
    const aud = payload.aud;
    const matches = Array.isArray(aud)
      ? aud.includes(opts.expectedAudience)
      : aud === opts.expectedAudience;
    if (!matches) return null;
  }

  let keys: JwkKey[];
  try {
    keys = await fetchJwks(opts.jwksUrl);
  } catch (err) {
    console.error(JSON.stringify({ message: "jwks fetch failed", url: opts.jwksUrl, error: String(err) }));
    return null;
  }
  const candidates = header.kid
    ? keys.filter((k) => k.kid === header.kid)
    : keys;
  if (candidates.length === 0) return null;

  const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const signature = base64UrlToUint8Array(parts[2]);

  for (const jwk of candidates) {
    try {
      let cryptoKey: CryptoKey;
      let verifyAlgo: { name: string; hash?: string };

      if (alg === "RS256" && jwk.kty === "RSA") {
        cryptoKey = await crypto.subtle.importKey(
          "jwk",
          jwk as JsonWebKey,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"]
        );
        verifyAlgo = { name: "RSASSA-PKCS1-v1_5" };
      } else if ((alg === "ES256" || alg === "ES384") && jwk.kty === "EC") {
        const expectedCrv = alg === "ES384" ? "P-384" : "P-256";
        if (jwk.crv && jwk.crv !== expectedCrv) continue;
        const hash = alg === "ES384" ? "SHA-384" : "SHA-256";
        cryptoKey = await crypto.subtle.importKey(
          "jwk",
          jwk as JsonWebKey,
          { name: "ECDSA", namedCurve: expectedCrv },
          false,
          ["verify"]
        );
        verifyAlgo = { name: "ECDSA", hash };
      } else {
        continue;
      }

      const valid = await crypto.subtle.verify(verifyAlgo, cryptoKey, signature, signingInput);
      if (valid) return payload;
    } catch {
      // Try next candidate key
    }
  }
  return null;
}

function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const chunk of cookieHeader.split(";")) {
    const idx = chunk.indexOf("=");
    if (idx === -1) continue;
    const k = chunk.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(chunk.slice(idx + 1).trim());
  }
  return null;
}

async function resolveMemberAuth(params: {
  db: D1Database;
  orgId: string;
  email: string;
  displayName: string;
  provider: "cloudflare_access" | "tailscale";
  autoProvision: boolean;
  defaultRole: "read" | "read_write";
}): Promise<AuthContext | null> {
  const normalizedEmail = params.email.trim().toLowerCase();
  if (!normalizedEmail) return null;

  const ws = await params.db
    .prepare("SELECT id FROM workspaces WHERE org_id = ? ORDER BY created_at ASC LIMIT 1")
    .bind(params.orgId)
    .first<{ id: string }>();
  if (!ws) return null;

  const existing = await params.db
    .prepare(
      `SELECT u.id AS user_id, u.email, u.display_name, m.role
       FROM users u
       JOIN workspace_members m ON m.user_id = u.id
       WHERE lower(u.email) = ? AND m.workspace_id = ?`
    )
    .bind(normalizedEmail, ws.id)
    .first<{ user_id: string; email: string; display_name: string; role: ApiKeyRole }>();

  const now = new Date().toISOString();

  if (existing) {
    await params.db
      .prepare("UPDATE users SET last_seen_at = ?, auth_provider = ? WHERE id = ?")
      .bind(now, params.provider, existing.user_id)
      .run();
    return {
      tokenType: "api_key",
      tokenId: `sso_${existing.user_id}`,
      actor: `${params.provider === "cloudflare_access" ? "cf" : "ts"}:${existing.email}`,
      workspaceId: ws.id,
      role: existing.role,
    };
  }

  if (!params.autoProvision) return null;

  // Auto-provision user with strictly non-admin defaultRole (read or read_write)
  const userId = `usr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const memberId = `mem_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const safeName = params.displayName.trim() || normalizedEmail.split("@")[0];

  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO users (id, email, display_name, auth_provider, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(email) DO UPDATE SET last_seen_at = excluded.last_seen_at`
      )
      .bind(userId, normalizedEmail, safeName, params.provider, now, now),
    params.db
      .prepare(
        `INSERT OR IGNORE INTO workspace_members (id, workspace_id, user_id, role, invited_by, created_at)
         SELECT ?, ?, id, ?, ?, ? FROM users WHERE lower(email) = ?`
      )
      .bind(memberId, ws.id, params.defaultRole, `auto:${params.provider}`, now, normalizedEmail),
  ]);

  return {
    tokenType: "api_key",
    tokenId: `sso_${userId}`,
    actor: `${params.provider === "cloudflare_access" ? "cf" : "ts"}:${normalizedEmail}`,
    workspaceId: ws.id,
    role: params.defaultRole,
  };
}

/**
 * Attempts Zero Trust authentication via:
 * 1) Cloudflare Access (`Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie, RS256 JWKS verified)
 * 2) Tailscale (`tsidp` OIDC JWT Bearer verified via JWKS, OR `Tailscale-User-Login` verified with constant-time `X-OpenDrive-Proxy-Secret`)
 */
export async function authenticateZeroTrust(
  request: Request,
  db: D1Database
): Promise<AuthContext | null> {
  let allSettings: NetworkAuthSettingsRow[] = [];
  try {
    const rows = await db
      .prepare(
        "SELECT * FROM network_auth_settings WHERE cf_access_enabled = 1 OR tailscale_enabled = 1"
      )
      .all<NetworkAuthSettingsRow>();
    allSettings = rows.results;
  } catch {
    return null;
  }
  if (allSettings.length === 0) return null;

  const cfJwt =
    request.headers.get("Cf-Access-Jwt-Assertion") ||
    readCookie(request.headers.get("Cookie"), "CF_Authorization");
  const authHeader = request.headers.get("Authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const providedProxySecret = request.headers.get("X-OpenDrive-Proxy-Secret") || "";
  const tsLogin = request.headers.get("Tailscale-User-Login") || "";
  const providedProxyHash = providedProxySecret ? await sha256Hex(providedProxySecret) : "";

  for (const settings of allSettings) {
    // 1) Cloudflare Zero Trust (Access) JWT verification
    if (
      cfJwt &&
      settings.cf_access_enabled === 1 &&
      settings.cf_access_team_domain &&
      settings.cf_access_aud
    ) {
      const teamHost = validateCfTeamDomain(settings.cf_access_team_domain);
      if (teamHost) {
        const issuer = `https://${teamHost}`;
        const jwksUrl = `${issuer}/cdn-cgi/access/certs`;

        const payload = await verifyJwtWithJwks(cfJwt, {
          jwksUrl,
          expectedIssuer: issuer,
          expectedAudience: settings.cf_access_aud,
        });

        if (payload) {
          const email =
            typeof payload.email === "string" && payload.email
              ? payload.email
              : typeof payload.common_name === "string" && payload.common_name
                ? `service-${payload.common_name}@${teamHost}`
                : "";
          if (email) {
            const matched = await resolveMemberAuth({
              db,
              orgId: settings.org_id,
              email,
              displayName: email.split("@")[0],
              provider: "cloudflare_access",
              autoProvision: settings.cf_access_auto_provision === 1,
              defaultRole: settings.cf_access_default_role,
            });
            if (matched) return matched;
          }
        }
      }
    }

    // 2) Tailscale authentication (OIDC tsidp JWT or shared-secret verified reverse proxy)
    if (settings.tailscale_enabled === 1) {
      if (settings.tailscale_mode === "oidc" && settings.tailscale_oidc_issuer && bearer && bearer.split(".").length === 3) {
        const issuer = validateHttpsIssuer(settings.tailscale_oidc_issuer);
        if (issuer) {
          const jwksUrl = `${issuer}/.well-known/jwks.json`;
          const payload = await verifyJwtWithJwks(bearer, {
            jwksUrl,
            expectedIssuer: issuer,
            expectedAudience: settings.tailscale_oidc_aud || undefined,
          });
          if (payload) {
            const email = String(payload.email || payload.preferred_username || payload.sub || "");
            const displayName = String(payload.name || email.split("@")[0]);
            if (email) {
              const matched = await resolveMemberAuth({
                db,
                orgId: settings.org_id,
                email,
                displayName,
                provider: "tailscale",
                autoProvision: settings.tailscale_auto_provision === 1,
                defaultRole: settings.tailscale_default_role,
              });
              if (matched) return matched;
            }
          }
        }
      } else if (
        settings.tailscale_mode === "proxy_secret" &&
        settings.tailscale_proxy_secret_hash &&
        providedProxyHash &&
        tsLogin
      ) {
        if (constantTimeEqualHex(providedProxyHash, settings.tailscale_proxy_secret_hash)) {
          const tsName = request.headers.get("Tailscale-User-Name") || tsLogin.split("@")[0];
          const matched = await resolveMemberAuth({
            db,
            orgId: settings.org_id,
            email: tsLogin,
            displayName: tsName,
            provider: "tailscale",
            autoProvision: settings.tailscale_auto_provision === 1,
            defaultRole: settings.tailscale_default_role,
          });
          if (matched) return matched;
        }
      }
    }
  }

  return null;
}
