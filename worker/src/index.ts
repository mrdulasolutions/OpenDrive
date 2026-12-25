import { Hono } from "hono";
import { cors } from "hono/cors";
import { authenticateRequest, extractBearerToken } from "./auth";
import { publicPasskeys, accountPasskeys, browserSession } from "./routes/passkeys";
import { DriveCoordinator } from "./drive-do";
import { issueBrowserTicket, redeemBrowserTicket } from "./routes/tickets";
import { registerMcpEndpoint } from "./mcp";
import { authenticateZeroTrust } from "./network-auth";
import { authedAdminRoutes, publicAdminRoutes } from "./routes/admin";
import { artifactRoutes } from "./routes/artifacts";
import { authedBrandingRoutes, publicBrandingRoutes } from "./routes/branding";
import { driveRoutes } from "./routes/drives";
import { featureRoutes } from "./routes/features";
import { folderRoutes } from "./routes/folders";
import { fileRoutes } from "./routes/files";
import { finderRoutes, claimFinder } from "./routes/finder";
import type { AppBindings, AppVariables } from "./routes/helpers";
import { memberRoutes, publicInviteRoutes } from "./routes/members";
import { networkRoutes } from "./routes/network";
import { authedShareRoutes, publicShareRoutes } from "./routes/shares";
import { speedRoutes } from "./routes/speed";
import { tokenRoutes } from "./routes/tokens";
import { uploadRoutes } from "./routes/uploads";
import { ensureSchema } from "./schema-init";

export { DriveCoordinator };

const app = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: [
      "Authorization",
      "Content-Type",
      "X-API-Key",
      "X-Expected-Revision",
      "X-OpenDrive-Path",
      "Range",
      "Cf-Access-Jwt-Assertion",
      "CF-Access-Client-Id",
      "CF-Access-Client-Secret",
      "X-OpenDrive-Proxy-Secret",
      "X-Share-Password",
    ],
    exposeHeaders: ["Content-Range", "Accept-Ranges", "ETag", "X-OpenDrive-Revision", "X-OpenDrive-Document-Id"],
  })
);

// Security headers & structured JSON request logging middleware
app.use("*", async (c, next) => {
  const start = Date.now();
  const requestId = crypto.randomUUID().slice(0, 12);
  c.set("requestId", requestId);
  await next();
  if ((c.req.path.startsWith("/v1/") || c.req.path.startsWith("/s/") || c.req.path === "/mcp" || c.req.path === "/mcp/web") && c.res.status !== 101) {
    c.res.headers.set("Cache-Control", "private, no-store");
  }
  c.res.headers.set("X-Content-Type-Options", "nosniff");
  c.res.headers.set("Referrer-Policy", "no-referrer");
  c.res.headers.set("X-Frame-Options", "DENY");
  const durationMs = Date.now() - start;
  console.log(
    JSON.stringify({
      request_id: requestId,
      method: c.req.method,
      path: c.req.routePath,
      status: c.res.status,
      duration_ms: durationMs,
    })
  );
});

app.onError((err, c) => {
  if (err instanceof SyntaxError && err.message.toLowerCase().includes("json")) {
    return c.json({ error: "bad_request", message: "Invalid JSON request body." }, 400);
  }
  console.error(
    JSON.stringify({
      request_id: c.get("requestId"),
      message: "unhandled error",
      type: err instanceof Error ? err.name : "Error",
    })
  );
  return c.json(
    {
      error: "internal_error",
      message: "Internal server error. Reference " + c.get("requestId"),
    },
    500
  );
});

// Public health, branding, one-time invite accept, share links, & bootstrap routes
app.get("/health", (c) => c.json({ ok: true, service: "opendrive" }));

// Zero-config D1 schema auto-initialization for 1-click Deploy to Cloudflare
app.use("/v1/*", async (c, next) => {
  await ensureSchema(c.env.DB);
  await next();
});
app.use("/s/*", async (c, next) => {
  await ensureSchema(c.env.DB);
  await next();
});
app.use("/mcp/*", async (c, next) => {
  await ensureSchema(c.env.DB);
  await next();
});

app.route("/s", publicShareRoutes);
app.route("/v1", publicAdminRoutes);
app.route("/v1", publicBrandingRoutes);
app.route("/v1", publicInviteRoutes);
app.post("/v1/finder/claim", claimFinder);
app.route("/v1/auth", publicPasskeys);

// Remote Streamable HTTP MCP endpoint
registerMcpEndpoint(app);

// Authentication guard for all other /v1/* routes (API key, sandbox token, Cloudflare Access, or Tailscale)
app.use("/v1/*", async (c, next) => {
  const marker = extractBearerToken(c.req.raw);
  const ticket = c.req.query("ticket");
  const auth = ticket ? await redeemBrowserTicket(c, ticket)
    : marker?.startsWith("od_session_") ? await browserSession(c, marker)
    : marker ? await authenticateRequest(c.req.raw, c.env.DB)
    : await authenticateZeroTrust(c.req.raw, c.env.DB);
  if (!auth) {
    return c.json(
      {
        error: "unauthorized",
        message: "Provide a valid Authorization: Bearer <token>, Cloudflare Access JWT, or Tailscale identity.",
      },
      401
    );
  }
  c.set("auth", auth);
  await next();
});

app.route("/v1/auth", accountPasskeys);
app.route("/v1", authedAdminRoutes);
app.route("/v1/finder", finderRoutes);
app.route("/v1", authedBrandingRoutes);
app.route("/v1", featureRoutes);
app.route("/v1", authedShareRoutes);
app.route("/v1", memberRoutes);
app.route("/v1", networkRoutes);
app.route("/v1", tokenRoutes);
app.route("/v1/artifacts", artifactRoutes);
app.post("/v1/drives/:driveId/browser-ticket", issueBrowserTicket);
app.route("/v1/drives", driveRoutes);
app.route("/v1/drives/:driveId", speedRoutes);
app.route("/v1/drives/:driveId/files", fileRoutes);
app.route("/v1/drives/:driveId/folders", folderRoutes);
app.route("/v1/drives/:driveId/uploads", uploadRoutes);

// Fallback: serve React Web Console via Workers Static Assets
app.all("*", async (c) => {
  if (c.req.path.startsWith("/v1/") || c.req.path.startsWith("/s/")) {
    return c.json({ error: "not_found", message: "Route not found." }, 404);
  }
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.json({ service: "opendrive", docs: "/v1/status" }, 404);
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
