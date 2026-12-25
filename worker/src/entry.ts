import { AuthorizationError, OAuthError, OAuthProvider, insufficientScope, type OAuthHelpers, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import worker from "./index";
import { lookupCredential, sha256Hex } from "./auth";
import { ensureSchema } from "./schema-init";

export { DriveCoordinator } from "./index";

const resourcePath = "/mcp/web";
type ConsentEnv = Env & { OAUTH_PROVIDER?: OAuthHelpers };
type Grant = { id: string; token: string };

function problem(message: string, status = 400) {
  return Response.json({ message }, { status, headers: { "Cache-Control": "no-store" } });
}

const supportedScopes = ["files", "offline_access"];
const accessLifetime = 900;

// KV can return a cached transaction in another location. After the provider
// validates the browser binding, accept at most one decision per handle in D1.
async function firstDecision(db: D1Database, handle: string) {
  await ensureSchema(db);
  const now = Date.now();
  const [, saved] = await db.batch([
    db.prepare("DELETE FROM oauth_decisions WHERE expires_at <= ?").bind(now),
    db.prepare("INSERT OR IGNORE INTO oauth_decisions (handle_hash, expires_at) VALUES (?, ?)")
      .bind(await sha256Hex(handle), now + 3600_000),
  ]);
  return saved.meta.changes === 1;
}

// Only the provider parses the authorization request, binds it to the browser
// and chooses a callback. Never take client identity or a redirect from the UI.
async function consent(req: Request, env: ConsentEnv, ctx: ExecutionContext) {
  const provider = env.OAUTH_PROVIDER!;
  const url = new URL(req.url);
  if (url.pathname === "/oauth/authorize" && req.method === "GET") {
    const request = await provider.parseAuthRequest(req);
    // An omitted scope requests the default shown on the approval screen.
    if (!url.searchParams.has("scope")) request.scope = [...supportedScopes];
    if (!request.scope.includes("files") || request.scope.some((s) => !supportedScopes.includes(s))) {
      return problem("This app must request files and may also request offline_access.");
    }
    const info = await provider.describeConsent(request);
    if (!request.redirectUri.startsWith("https://") || info.redirectIsLoopback) {
      return problem("Use an HTTPS web app callback. For local clients use /mcp.");
    }
    if (!request.codeChallenge || request.codeChallengeMethod !== "S256") {
      return problem("This web connector needs PKCE with S256.");
    }
    const shell = await env.ASSETS.fetch(new URL("/", url));
    if (!shell.ok) return problem("The OpenDrive console is unavailable.", 503);
    const { handle, headers } = await provider.beginConsent(request);
    const details = encodeURIComponent(JSON.stringify({
      handle, host: info.redirectHost, domain: info.clientDomain, scope: info.scope,
    }));
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const html = (await shell.text()).replace("<head>", `<head><meta name="opendrive-consent" content="${details}">`);
    return new Response(html, { headers });
  }

  if (url.pathname !== "/oauth/decision" || req.method !== "POST") return problem("Not found.", 404);
  if (req.headers.get("Origin") !== url.origin || !req.headers.get("Content-Type")?.startsWith("application/json")) {
    return problem("Return to OpenDrive to review the request.", 403);
  }
  const body = await req.json<{
    handle: string; approve: boolean; drive_id: string; folder_prefix: string;
    access: "read" | "read_write"; duration: number;
  }>();
  if (typeof body?.handle !== "string") return problem("Invalid request.");
  if (body.approve === false) {
    const declined = await provider.denyConsent(req, body.handle);
    if (!await firstDecision(env.DB, body.handle)) return problem("This request was already reviewed.", 409);
    declined.headers.delete("Location");
    return Response.json({ redirect: declined.redirectTo }, { headers: declined.headers });
  }
  if (body.approve !== true || !req.headers.get("Authorization")?.startsWith("Bearer od_") ||
      typeof body.drive_id !== "string" || !body.drive_id || typeof body.folder_prefix !== "string" ||
      !["read", "read_write"].includes(body.access) || ![accessLifetime, 3600, 14400, 43200, 0].includes(body.duration)) {
    return problem("Choose a drive, permission and duration.");
  }
  const approved = await provider.approveConsent(req, body.handle);
  if (!await firstDecision(env.DB, body.handle)) return problem("This request was already reviewed.", 409);
  if (!approved.request.scope.includes("files") ||
      (!approved.request.scope.includes("offline_access") && body.duration !== accessLifetime)) {
    return problem("Start again with the permissions supported by this app.");
  }
  const host = new URL(approved.request.redirectUri).host;
  // The same API enforces roles, scope, audit logging and lockdown for all clients.
  const result = await worker.fetch(new Request(url.origin + "/v1/sandbox-tokens", {
    method: "POST", headers: {
      Authorization: req.headers.get("Authorization")!, Cookie: req.headers.get("Cookie") || "",
      Origin: url.origin, "Content-Type": "application/json",
    },
    body: JSON.stringify({
      drive_id: body.drive_id, folder_prefix: body.folder_prefix, access: body.access,
      name: host + " (web)", ...(body.duration === 0 ? { no_expiry: true } : { ttl_seconds: body.duration }),
    }),
  }), env, ctx);
  if (!result.ok) return result;
  const { sandbox_token: pass } = await result.json<{ sandbox_token: Grant }>();
  try {
    // The library encrypts props. The web client receives only OAuth credentials.
    const { redirectTo } = await provider.completeAuthorization({
      request: approved.request, userId: pass.id, scope: approved.request.scope,
      metadata: { host }, props: { id: pass.id, token: pass.token }, revokeExistingGrants: false,
    });
    return Response.json({ redirect: redirectTo }, { headers: approved.headers });
  } catch (error) {
    await env.DB.prepare("UPDATE sandbox_tokens SET revoked_at=? WHERE id=?").bind(new Date().toISOString(), pass.id).run();
    throw error;
  }
}

function webProvider(origin: string) {
  return new OAuthProvider<ConsentEnv>({
    apiRoute: resourcePath,
    resourceMetadata: { resource: origin + resourcePath, resource_name: "OpenDrive" },
    authorizeEndpoint: "/oauth/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: supportedScopes,
    requiredScopes: ["files"],
    accessTokenTTL: accessLifetime,
    // A user-selected expiry is enforced by D1 on every call and refresh.
    refreshTokenTTL: undefined,
    // Dynamic registration has an idle lifetime independent of the drive pass.
    clientRegistrationTTL: 90 * 86400,
    async tokenExchangeCallback({ env, props, scope, requestedScope, grantType }) {
      if (!requestedScope.includes("files")) {
        throw new OAuthError("invalid_scope", { description: "File access is required." });
      }
      if (grantType === "refresh_token" && !scope.includes("offline_access")) {
        throw new OAuthError("invalid_grant", { description: "Renewal was not approved." });
      }
      await ensureSchema(env.DB);
      const pass = await lookupCredential(env.DB, { id: (props as Grant).id }, true);
      if (!pass) throw new OAuthError("invalid_grant", { description: "The OpenDrive pass has ended." });
      if (!requestedScope.includes("offline_access")) return { refreshTokenTTL: 0 };
      if (!pass.expiresAt) return;
      const remaining = Math.max(60, Math.floor((Date.parse(pass.expiresAt) - Date.now()) / 1000));
      return { accessTokenTTL: Math.min(accessLifetime, remaining), refreshTokenTTL: remaining };
    },
    apiHandler: {
      async fetch(req, env, ctx) {
        if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
        const { auth, props: pass } = ctx as OAuthResourceContext<Grant>;
        if (!auth.scope.includes("files")) return insufficientScope(auth, ["files"]);
        // Drop caller-supplied API keys, cookies and proxy headers at this boundary.
        return worker.fetch(new Request(origin + resourcePath, {
          method: "POST", headers: { Authorization: "Bearer " + pass.token, "Content-Type": "application/json" },
          body: req.body,
        }), env, ctx);
      },
    },
    defaultHandler: { fetch: consent },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== resourcePath && !url.pathname.startsWith("/oauth/") && !url.pathname.startsWith("/.well-known/oauth-")) {
      return worker.fetch(request, env, ctx);
    }
    try {
      if (url.pathname === "/oauth/register" || url.pathname === "/oauth/authorize") {
        const key = [url.host, url.pathname, request.headers.get("CF-Connecting-IP") || "local"].join("|");
        if (!(await env.OAUTH_LIMIT.limit({ key })).success) {
          return Response.json({ error: "temporarily_unavailable" },
            { status: 429, headers: { "Retry-After": "60", "Cache-Control": "no-store" } });
        }
      }
      // Keep the provider and its discovery metadata bound to this deployment origin.
      // Support clients that try the root metadata before the resource-specific URL.
      if (url.pathname === "/.well-known/oauth-protected-resource") {
        url.pathname += resourcePath;
        request = new Request(url, request);
      }
      return await webProvider(url.origin).fetch(request, { ...env }, ctx);
    } catch (err) {
      if (err instanceof AuthorizationError || err instanceof SyntaxError) {
        return problem("This request is invalid or has expired. Start again from your AI app.");
      }
      console.error("Web connector request failed", err instanceof Error ? err.name : "Error");
      return problem("Could not connect. Start again from your AI app.", 500);
    }
  },
} satisfies ExportedHandler<Env>;
