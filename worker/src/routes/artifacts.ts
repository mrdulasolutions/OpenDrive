import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { commitFilesToArtifactsRepo, type CommitArtifactsFile } from "../artifacts-git";
import { canWrite, sha256Hex } from "../auth";
import { postWriteIndexing } from "../governance";
import { extractOutline } from "../outline";
import { scanForSecretsAndPii } from "../secrets-guard";
import { inferMimeAndBinary, normalizePath, splitPath, type FileRecord } from "../types";
import type { AppBindings, AppContext, AppVariables } from "./helpers";
import { recordAudit, resolveDrive } from "./helpers";

export const artifactRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

const MIN_TOKEN_TTL = 60;
const MAX_TOKEN_TTL = 31_536_000;
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const ARTIFACT_ERROR_CODES = new Set<ArtifactsErrorCode>([
  "ALREADY_EXISTS",
  "NOT_FOUND",
  "CREATE_IN_PROGRESS",
  "IMPORT_IN_PROGRESS",
  "FORK_IN_PROGRESS",
  "INVALID_INPUT",
  "INVALID_REPO_NAME",
  "INVALID_TTL",
  "INVALID_URL",
  "REMOTE_AUTH_REQUIRED",
  "UPSTREAM_UNAVAILABLE",
  "MEMORY_LIMIT",
  "INTERNAL_ERROR",
]);

interface ArtifactLinkRow {
  id: string;
  workspace_id: string;
  drive_id: string | null;
  repo_name: string;
  parent_repo_name: string | null;
  description: string;
  created_by: string;
  created_at: string;
}

interface ArtifactProposalRow {
  id: string;
  workspace_id: string;
  drive_id: string | null;
  source_repo: string;
  fork_repo: string;
  title: string;
  description: string;
  status: "open" | "merged" | "closed";
  created_by: string;
  sandbox_status: "none" | "passed" | "failed";
  sandbox_output: string;
  comments_json: string;
  created_at: string;
  updated_at: string;
}

interface ProposalComment {
  id: string;
  actor: string;
  body: string;
  created_at: string;
}

function formatProposal(row: ArtifactProposalRow) {
  let comments: ProposalComment[] = [];
  try {
    const parsed: unknown = JSON.parse(row.comments_json);
    if (Array.isArray(parsed)) comments = parsed as ProposalComment[];
  } catch {
    comments = [];
  }
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    drive_id: row.drive_id,
    source_repo: row.source_repo,
    fork_repo: row.fork_repo,
    title: row.title,
    description: row.description,
    status: row.status,
    created_by: row.created_by,
    sandbox_status: row.sandbox_status,
    sandbox_output: row.sandbox_output,
    comments,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function validateRepoName(raw: string): string | null {
  const name = raw.trim();
  if (!REPO_NAME_RE.test(name) || name.includes("..")) {
    return null;
  }
  return name;
}

function validateImportHttpsUrl(raw: string): string | null {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    host.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    return null;
  }
  return parsed.toString();
}

function clampTokenTtl(raw: unknown, fallback = 3600): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), MIN_TOKEN_TTL), MAX_TOKEN_TTL);
}

/**
 * Strips any `?expires=...` suffix from an Artifacts token before placing it in the
 * HTTP Basic password slot (`https://x-access-token:<token>@...`).
 */
export function formatGitCloneUrl(remote: string, plaintextToken: string): string {
  const qIdx = plaintextToken.indexOf("?");
  const basicPassword = qIdx === -1 ? plaintextToken : plaintextToken.slice(0, qIdx);
  try {
    const url = new URL(remote);
    url.username = "x-access-token";
    url.password = basicPassword;
    return url.toString();
  } catch {
    return remote.replace(
      /^https:\/\//i,
      `https://x-access-token:${encodeURIComponent(basicPassword)}@`
    );
  }
}

function getArtifactsErrorCode(err: unknown): ArtifactsErrorCode | null {
  if (!err || typeof err !== "object") return null;
  const maybe = err as { code?: unknown };
  if (typeof maybe.code === "string" && ARTIFACT_ERROR_CODES.has(maybe.code as ArtifactsErrorCode)) {
    return maybe.code as ArtifactsErrorCode;
  }
  return null;
}

function handleArtifactsError(c: AppContext, err: unknown): Response {
  const code = getArtifactsErrorCode(err);
  const message = err instanceof Error ? err.message : String(err);

  if (!code) {
    return c.json({ error: "artifacts_error", message }, 500);
  }

  let status: ContentfulStatusCode = 500;
  let retryable = false;

  switch (code) {
    case "NOT_FOUND":
      status = 404;
      break;
    case "ALREADY_EXISTS":
      status = 409;
      break;
    case "CREATE_IN_PROGRESS":
    case "IMPORT_IN_PROGRESS":
    case "FORK_IN_PROGRESS":
      status = 409;
      retryable = true;
      break;
    case "INVALID_REPO_NAME":
    case "INVALID_INPUT":
    case "INVALID_TTL":
    case "INVALID_URL":
      status = 400;
      break;
    case "REMOTE_AUTH_REQUIRED":
      status = 401;
      break;
    case "UPSTREAM_UNAVAILABLE":
      status = 502;
      break;
    case "MEMORY_LIMIT":
      status = 413;
      break;
    case "INTERNAL_ERROR":
    default:
      status = 500;
      break;
  }

  return c.json({ error: code, message, ...(retryable ? { retryable: true } : {}) }, status);
}

async function getRepoWithRetry(artifacts: Artifacts, name: string, maxAttempts = 3): Promise<ArtifactsRepo> {
  let attempt = 0;
  while (true) {
    try {
      return await artifacts.get(name);
    } catch (err) {
      const code = getArtifactsErrorCode(err);
      attempt++;
      if (
        attempt < maxAttempts &&
        (code === "IMPORT_IN_PROGRESS" || code === "FORK_IN_PROGRESS" || code === "CREATE_IN_PROGRESS")
      ) {
        await new Promise((r) => setTimeout(r, 250 * attempt));
        continue;
      }
      throw err;
    }
  }
}

async function withRepo<T>(
  artifacts: Artifacts,
  name: string,
  fn: (repo: ArtifactsRepo) => Promise<T>
): Promise<T> {
  const repo = await getRepoWithRetry(artifacts, name);
  try {
    return await fn(repo);
  } finally {
    repo[Symbol.dispose]?.();
  }
}

async function walkTreeFiles(
  repo: ArtifactsRepo,
  treeHash: string,
  prefix = "",
  maxFiles = 50
): Promise<Array<{ path: string; hash: string; mode: string }>> {
  const collected: Array<{ path: string; hash: string; mode: string }> = [];

  async function visit(hash: string, dirPrefix: string): Promise<void> {
    if (collected.length >= maxFiles) return;
    const entries = await repo.readTree(hash);
    if (!entries) return;

    for (const entry of entries) {
      if (collected.length >= maxFiles) break;
      const fullPath = dirPrefix ? `${dirPrefix}/${entry.name}` : entry.name;
      if (entry.type === "tree") {
        await visit(entry.hash, fullPath);
      } else if (entry.type === "blob" || entry.type === "exec") {
        collected.push({ path: fullPath, hash: entry.hash, mode: entry.mode });
      }
    }
  }

  await visit(treeHash, prefix);
  return collected;
}

function validateBasicYaml(text: string): string | null {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\t+/.test(line)) {
      return `Line ${i + 1}: tabs are not allowed for YAML indentation.`;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---" || trimmed === "...") continue;
    // Check obviously unclosed single/double quotes on single-line scalars
    const strippedComment = trimmed.replace(/\s+#.*$/, "");
    const dqCount = (strippedComment.match(/(?<!\\)"/g) || []).length;
    if (dqCount % 2 !== 0) {
      return `Line ${i + 1}: unmatched double quote.`;
    }
  }
  return null;
}

function ensureArtifactsBinding(c: AppContext): Artifacts | null {
  return c.env.ARTIFACTS ?? null;
}

function runInBackground(c: AppContext, promise: Promise<unknown>): void {
  const safe = promise.catch((err) => {
    console.error(JSON.stringify({ message: "artifacts_bg_error", error: String(err) }));
  });
  try {
    c.executionCtx.waitUntil(safe);
  } catch {
    // Direct test invocation
  }
}

// ---------------------------------------------------------------------------
// GET /v1/artifacts/repos — List repos merged with D1 artifact_links
// ---------------------------------------------------------------------------
/**
 * Cloudflare Artifacts repo names are global to the binding, which every
 * workspace on a deployment shares. A repo belongs to the workspace whose
 * artifact_links row names it; all per-repo routes must check this.
 */
export async function repoOwnedByWorkspace(db: D1Database, workspaceId: string, repoName: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS owned FROM artifact_links WHERE repo_name = ? AND workspace_id = ?")
    .bind(repoName, workspaceId)
    .first<{ owned: number }>();
  return Boolean(row);
}

artifactRoutes.get("/repos", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const auth = c.get("auth");
  const cursor = c.req.query("cursor") || undefined;

  try {
    const [listRes, linksRes] = await Promise.all([
      artifacts.list({ limit: 100, cursor }),
      c.env.DB.prepare("SELECT * FROM artifact_links WHERE workspace_id = ?")
        .bind(auth.workspaceId)
        .all<ArtifactLinkRow>(),
    ]);

    const linkByRepo = new Map<string, ArtifactLinkRow>();
    for (const link of linksRes.results) {
      linkByRepo.set(link.repo_name, link);
    }

    // The Artifacts namespace is shared by every workspace on this deployment;
    // only show repos linked to the caller's workspace.
    const repos = listRes.repos.filter((r) => linkByRepo.has(r.name)).map((r) => {
      const link = linkByRepo.get(r.name) ?? null;
      return {
        ...r,
        drive_id: link?.drive_id ?? null,
        parent_repo_name: link?.parent_repo_name ?? null,
        link_description: link?.description ?? null,
        created_by: link?.created_by ?? null,
      };
    });

    return c.json({
      repos,
      total: listRes.total,
      cursor: listRes.cursor ?? null,
    });
  } catch (err) {
    return handleArtifactsError(c, err);
  }
});

// ---------------------------------------------------------------------------
// POST /v1/artifacts/repos/import — Import an external Git repo over HTTPS
// ---------------------------------------------------------------------------
artifactRoutes.post("/repos/import", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const auth = c.get("auth");
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }

  const body = await c.req.json<{
    url?: string;
    name?: string;
    branch?: string;
    depth?: number;
    description?: string;
    drive_id?: string;
  }>();

  const validUrl = validateImportHttpsUrl(body.url || "");
  if (!validUrl) {
    return c.json(
      { error: "INVALID_URL", message: "A valid public HTTPS repository URL is required." },
      400
    );
  }

  const repoName = validateRepoName(body.name || "");
  if (!repoName) {
    return c.json(
      { error: "INVALID_REPO_NAME", message: "Repository name must be alphanumeric with . _ - allowed." },
      400
    );
  }

  let resolvedDriveId: string | null = null;
  if (body.drive_id) {
    const drive = await resolveDrive(c.env.DB, auth.workspaceId, body.drive_id);
    if (!drive) return c.json({ error: "not_found", message: "Linked drive not found." }, 404);
    resolvedDriveId = drive.id;
  }

  const description = (body.description || "").trim().slice(0, 500);
  const depth =
    body.depth !== undefined && Number.isFinite(body.depth) && body.depth > 0
      ? Math.floor(body.depth)
      : undefined;

  try {
    const imported = await artifacts.import({
      source: {
        url: validUrl,
        ...(body.branch ? { branch: body.branch.trim() } : {}),
        ...(depth ? { depth } : {}),
      },
      target: {
        name: repoName,
        opts: {
          ...(description ? { description } : {}),
        },
      },
    });

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO artifact_links
       (id, workspace_id, drive_id, repo_name, parent_repo_name, description, created_by, created_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?)
       ON CONFLICT(repo_name) DO UPDATE SET
         drive_id = excluded.drive_id,
         description = excluded.description
       WHERE artifact_links.workspace_id = excluded.workspace_id`
    )
      .bind(
        `art_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`,
        auth.workspaceId,
        resolvedDriveId,
        repoName,
        description,
        auth.actor,
        now
      )
      .run();

    await recordAudit(c.env.DB, auth, "artifacts.import", resolvedDriveId, repoName, {
      url: validUrl,
      branch: body.branch ?? null,
    });

    return c.json(
      {
        repo: {
          id: imported.id,
          name: imported.name,
          description: imported.description,
          defaultBranch: imported.defaultBranch,
          remote: imported.remote,
          drive_id: resolvedDriveId,
        },
        token: imported.token,
        git_clone_url: formatGitCloneUrl(imported.remote, imported.token),
      },
      201
    );
  } catch (err) {
    return handleArtifactsError(c, err);
  }
});

// ---------------------------------------------------------------------------
// POST /v1/artifacts/repos — Create a new Artifacts repo
// ---------------------------------------------------------------------------
artifactRoutes.post("/repos", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const auth = c.get("auth");
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }

  const body = await c.req.json<{
    name?: string;
    description?: string;
    drive_id?: string;
    default_branch?: string;
  }>();

  const repoName = validateRepoName(body.name || "");
  if (!repoName) {
    return c.json(
      { error: "INVALID_REPO_NAME", message: "Repository name must be alphanumeric with . _ - allowed." },
      400
    );
  }

  let resolvedDriveId: string | null = null;
  if (body.drive_id) {
    const drive = await resolveDrive(c.env.DB, auth.workspaceId, body.drive_id);
    if (!drive) return c.json({ error: "not_found", message: "Linked drive not found." }, 404);
    resolvedDriveId = drive.id;
  }

  const description = (body.description || "").trim().slice(0, 500);
  const setDefaultBranch = body.default_branch?.trim() || undefined;

  try {
    const created = await artifacts.create(repoName, {
      ...(description ? { description } : {}),
      ...(setDefaultBranch ? { setDefaultBranch } : {}),
    });

    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO artifact_links
       (id, workspace_id, drive_id, repo_name, parent_repo_name, description, created_by, created_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?)
       ON CONFLICT(repo_name) DO UPDATE SET
         drive_id = excluded.drive_id,
         description = excluded.description
       WHERE artifact_links.workspace_id = excluded.workspace_id`
    )
      .bind(
        `art_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`,
        auth.workspaceId,
        resolvedDriveId,
        repoName,
        description,
        auth.actor,
        now
      )
      .run();

    await recordAudit(c.env.DB, auth, "artifacts.create", resolvedDriveId, repoName, {
      default_branch: created.defaultBranch,
    });

    return c.json(
      {
        repo: {
          id: created.id,
          name: created.name,
          description: created.description,
          defaultBranch: created.defaultBranch,
          remote: created.remote,
          drive_id: resolvedDriveId,
        },
        token: created.token,
        git_clone_url: formatGitCloneUrl(created.remote, created.token),
      },
      201
    );
  } catch (err) {
    return handleArtifactsError(c, err);
  }
});

// ---------------------------------------------------------------------------
// GET /v1/artifacts/repos/:name — Repo metadata, log, tokens, and root tree
// ---------------------------------------------------------------------------
artifactRoutes.get("/repos/:name", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const auth = c.get("auth");
  const repoName = validateRepoName(c.req.param("name") || "");
  if (!repoName) {
    return c.json({ error: "INVALID_REPO_NAME", message: "Invalid repository name." }, 400);
  }
  if (!(await repoOwnedByWorkspace(c.env.DB, auth.workspaceId, repoName))) {
    return c.json({ error: "not_found", message: "Repository not found." }, 404);
  }

  try {
    const data = await withRepo(artifacts, repoName, async (repo) => {
      const [info, commits, tokenList] = await Promise.all([
        repo.info(),
        repo.log({ limit: 30 }),
        repo.listTokens(),
      ]);
      const tree = commits.length > 0 ? ((await repo.readTree(commits[0].treeHash)) ?? []) : [];
      return { info, commits, tokens: tokenList.tokens, tree };
    });

    const link = await c.env.DB.prepare(
      "SELECT * FROM artifact_links WHERE repo_name = ? AND workspace_id = ?"
    )
      .bind(repoName, auth.workspaceId)
      .first<ArtifactLinkRow>();

    return c.json({
      repo: {
        ...data.info,
        drive_id: link?.drive_id ?? null,
        parent_repo_name: link?.parent_repo_name ?? null,
      },
      link: link ?? null,
      commits: data.commits,
      tokens: data.tokens,
      tree: data.tree,
    });
  } catch (err) {
    return handleArtifactsError(c, err);
  }
});

// ---------------------------------------------------------------------------
// GET /v1/artifacts/repos/:name/tree?ref=HEAD&path=
// ---------------------------------------------------------------------------
artifactRoutes.get("/repos/:name/tree", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const repoName = validateRepoName(c.req.param("name") || "");
  if (!repoName) {
    return c.json({ error: "INVALID_REPO_NAME", message: "Invalid repository name." }, 400);
  }
  if (!(await repoOwnedByWorkspace(c.env.DB, c.get("auth").workspaceId, repoName))) {
    return c.json({ error: "not_found", message: "Repository not found." }, 404);
  }

  const ref = (c.req.query("ref") || "HEAD").trim();
  const rawPath = (c.req.query("path") || "").replace(/^\/+|\/+$/g, "");
  const segments = rawPath ? rawPath.split("/").filter(Boolean) : [];

  try {
    const result = await withRepo(artifacts, repoName, async (repo) => {
      const commits = await repo.log({ ref, limit: 1 });
      if (commits.length === 0) {
        return { found: true, entries: [] as ArtifactsTreeEntry[] };
      }

      let currentTreeHash = commits[0].treeHash;
      for (const seg of segments) {
        const entries = await repo.readTree(currentTreeHash);
        if (!entries) return { found: false, entries: [] as ArtifactsTreeEntry[] };
        const next = entries.find((e) => e.name === seg && e.type === "tree");
        if (!next) return { found: false, entries: [] as ArtifactsTreeEntry[] };
        currentTreeHash = next.hash;
      }

      const finalEntries = await repo.readTree(currentTreeHash);
      return { found: finalEntries !== null, entries: finalEntries ?? [] };
    });

    if (!result.found) {
      return c.json({ error: "NOT_FOUND", message: `Tree path '${rawPath}' not found at '${ref}'.` }, 404);
    }

    return c.json({ ref, path: rawPath, entries: result.entries });
  } catch (err) {
    return handleArtifactsError(c, err);
  }
});

// ---------------------------------------------------------------------------
// GET /v1/artifacts/repos/:name/file?ref=HEAD&path=...
// ---------------------------------------------------------------------------
artifactRoutes.get("/repos/:name/file", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const repoName = validateRepoName(c.req.param("name") || "");
  if (!repoName) {
    return c.json({ error: "INVALID_REPO_NAME", message: "Invalid repository name." }, 400);
  }
  if (!(await repoOwnedByWorkspace(c.env.DB, c.get("auth").workspaceId, repoName))) {
    return c.json({ error: "not_found", message: "Repository not found." }, 404);
  }

  const ref = (c.req.query("ref") || "HEAD").trim();
  const path = (c.req.query("path") || "").replace(/^\/+/, "").trim();
  if (!path) {
    return c.json({ error: "INVALID_INPUT", message: "Query parameter 'path' is required." }, 400);
  }

  try {
    const fileData = await withRepo(artifacts, repoName, async (repo) => {
      const blob = await repo.readFile({ ref, path });
      if (!blob) return null;
      const inferred = inferMimeAndBinary(path, blob.type || undefined);
      const isBinary = inferred.isBinary;
      const text = !isBinary && blob.size <= 2_097_152 ? await blob.text() : "";
      return {
        path,
        ref,
        content_type: blob.type || inferred.format,
        size: blob.size,
        text,
        is_binary: isBinary,
      };
    });

    if (!fileData) {
      return c.json({ error: "NOT_FOUND", message: `File '${path}' not found at '${ref}'.` }, 404);
    }

    return c.json(fileData);
  } catch (err) {
    return handleArtifactsError(c, err);
  }
});

// ---------------------------------------------------------------------------
// POST /v1/artifacts/repos/:name/tokens — Create scoped token
// ---------------------------------------------------------------------------
artifactRoutes.post("/repos/:name/tokens", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const auth = c.get("auth");
  const repoName = validateRepoName(c.req.param("name") || "");
  if (!repoName) {
    return c.json({ error: "INVALID_REPO_NAME", message: "Invalid repository name." }, 400);
  }
  if (!(await repoOwnedByWorkspace(c.env.DB, auth.workspaceId, repoName))) {
    return c.json({ error: "not_found", message: "Repository not found." }, 404);
  }

  const body = await c.req.json<{ scope?: "read" | "write"; ttl_seconds?: number }>().catch(() => ({} as { scope?: "read" | "write"; ttl_seconds?: number }));
  const scope: "read" | "write" = body.scope === "read" ? "read" : "write";
  if (scope === "write" && !canWrite(auth)) {
    return c.json({ error: "read_only", message: "Creating a write token requires write permission." }, 403);
  }

  const ttl = clampTokenTtl(body.ttl_seconds, 3600);

  try {
    const result = await withRepo(artifacts, repoName, async (repo) => {
      const [info, token] = await Promise.all([repo.info(), repo.createToken(scope, ttl)]);
      return {
        token,
        git_clone_url: formatGitCloneUrl(info.remote, token.plaintext),
      };
    });

    await recordAudit(c.env.DB, auth, "artifacts.token.create", null, repoName, {
      scope,
      ttl_seconds: ttl,
      token_id: result.token.id,
    });

    return c.json(result, 201);
  } catch (err) {
    return handleArtifactsError(c, err);
  }
});

// ---------------------------------------------------------------------------
// DELETE /v1/artifacts/repos/:name/tokens/:tokenId — Revoke a repo token
// ---------------------------------------------------------------------------
artifactRoutes.delete("/repos/:name/tokens/:tokenId", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const auth = c.get("auth");
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }

  const repoName = validateRepoName(c.req.param("name") || "");
  if (!repoName) {
    return c.json({ error: "INVALID_REPO_NAME", message: "Invalid repository name." }, 400);
  }
  if (!(await repoOwnedByWorkspace(c.env.DB, auth.workspaceId, repoName))) {
    return c.json({ error: "not_found", message: "Repository not found." }, 404);
  }
  const tokenId = (c.req.param("tokenId") || "").trim();
  if (!tokenId) {
    return c.json({ error: "INVALID_INPUT", message: "tokenId is required." }, 400);
  }

  try {
    const revoked = await withRepo(artifacts, repoName, (repo) => repo.revokeToken(tokenId));
    await recordAudit(c.env.DB, auth, "artifacts.token.revoke", null, repoName, {
      token_id: tokenId,
      revoked,
    });
    return c.json({ revoked, token_id: tokenId });
  } catch (err) {
    return handleArtifactsError(c, err);
  }
});

// ---------------------------------------------------------------------------
// POST /v1/artifacts/repos/:name/fork — Fork repo, mint write token & open Agent PR proposal
// ---------------------------------------------------------------------------
artifactRoutes.post("/repos/:name/fork", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const auth = c.get("auth");
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }

  const sourceName = validateRepoName(c.req.param("name") || "");
  if (!sourceName) {
    return c.json({ error: "INVALID_REPO_NAME", message: "Invalid source repository name." }, 400);
  }
  if (!(await repoOwnedByWorkspace(c.env.DB, auth.workspaceId, sourceName))) {
    return c.json({ error: "not_found", message: "Repository not found." }, 404);
  }

  const body = await c.req
    .json<{
      fork_name?: string;
      title?: string;
      description?: string;
      drive_id?: string;
      ttl_seconds?: number;
    }>()
    .catch(() => ({} as {
      fork_name?: string;
      title?: string;
      description?: string;
      drive_id?: string;
      ttl_seconds?: number;
    }));

  const defaultForkName = `${sourceName}-fork-${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}`;
  const forkName = validateRepoName(body.fork_name || defaultForkName);
  if (!forkName) {
    return c.json({ error: "INVALID_REPO_NAME", message: "Invalid fork repository name." }, 400);
  }

  const ttl = clampTokenTtl(body.ttl_seconds, 3600);
  const description = (body.description || "").trim().slice(0, 1000);
  const title = (body.title || `Agent PR: ${forkName} -> ${sourceName}`).trim().slice(0, 200);

  let resolvedDriveId: string | null = null;
  if (body.drive_id) {
    const drive = await resolveDrive(c.env.DB, auth.workspaceId, body.drive_id);
    if (!drive) return c.json({ error: "not_found", message: "Linked drive not found." }, 404);
    resolvedDriveId = drive.id;
  } else {
    const parentLink = await c.env.DB.prepare(
      "SELECT drive_id FROM artifact_links WHERE repo_name = ? AND workspace_id = ?"
    )
      .bind(sourceName, auth.workspaceId)
      .first<{ drive_id: string | null }>();
    resolvedDriveId = parentLink?.drive_id ?? null;
  }
  if (
    auth.tokenType === "sandbox_token" &&
    auth.scopedDriveId &&
    resolvedDriveId &&
    resolvedDriveId !== auth.scopedDriveId
  ) {
    return c.json({ error: "scope_denied", message: "Sandbox token is not scoped to this drive." }, 403);
  }

  try {
    const forkResult = await withRepo(artifacts, sourceName, (repo) =>
      repo.fork(forkName, {
        ...(description ? { description } : {}),
        defaultBranchOnly: true,
      })
    );

    let scopedToken: ArtifactsCreateTokenResult | null = null;
    try {
      scopedToken = await withRepo(artifacts, forkName, (forkRepo) =>
        forkRepo.createToken("write", ttl)
      );
    } catch (tokenErr) {
      const code = getArtifactsErrorCode(tokenErr);
      if (code !== "FORK_IN_PROGRESS" && code !== "CREATE_IN_PROGRESS") {
        throw tokenErr;
      }
    }

    const tokenPlaintext = scopedToken ? scopedToken.plaintext : forkResult.token;
    const tokenPayload = scopedToken ?? {
      id: "initial",
      plaintext: forkResult.token,
      scope: "write" as const,
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
    };

    const now = new Date().toISOString();
    const proposalId = `prop_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO artifact_links
         (id, workspace_id, drive_id, repo_name, parent_repo_name, description, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo_name) DO UPDATE SET
           parent_repo_name = excluded.parent_repo_name,
           drive_id = excluded.drive_id,
           description = excluded.description
         WHERE artifact_links.workspace_id = excluded.workspace_id`
      ).bind(
        `art_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`,
        auth.workspaceId,
        resolvedDriveId,
        forkName,
        sourceName,
        description,
        auth.actor,
        now
      ),
      c.env.DB.prepare(
        `INSERT INTO artifact_proposals
         (id, workspace_id, drive_id, source_repo, fork_repo, title, description, status, created_by, sandbox_status, sandbox_output, comments_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, 'none', '', '[]', ?, ?)`
      ).bind(
        proposalId,
        auth.workspaceId,
        resolvedDriveId,
        sourceName,
        forkName,
        title,
        description,
        auth.actor,
        now,
        now
      ),
    ]);

    const proposalRow = await c.env.DB.prepare("SELECT * FROM artifact_proposals WHERE id = ?")
      .bind(proposalId)
      .first<ArtifactProposalRow>();

    await recordAudit(c.env.DB, auth, "artifacts.fork", resolvedDriveId, proposalId, {
      source_repo: sourceName,
      fork_repo: forkName,
    });

    return c.json(
      {
        fork: {
          id: forkResult.id,
          name: forkResult.name,
          description: forkResult.description,
          defaultBranch: forkResult.defaultBranch,
          remote: forkResult.remote,
          drive_id: resolvedDriveId,
          parent_repo_name: sourceName,
        },
        token: tokenPayload,
        git_clone_url: formatGitCloneUrl(forkResult.remote, tokenPlaintext),
        proposal: proposalRow ? formatProposal(proposalRow) : null,
      },
      201
    );
  } catch (err) {
    return handleArtifactsError(c, err);
  }
});

// ---------------------------------------------------------------------------
// POST /v1/artifacts/repos/:name/sync-drive — Commit & push drive files into Artifacts repo
// ---------------------------------------------------------------------------
const MAX_GIT_SYNC_BLOB_BYTES = 5 * 1024 * 1024; // 5 MB (larger files become *.r2-pointer.json)
const MAX_GIT_SYNC_FILES = 100;

artifactRoutes.post("/repos/:name/sync-drive", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const auth = c.get("auth");
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }

  const repoName = validateRepoName(c.req.param("name") || "");
  if (!repoName) {
    return c.json({ error: "INVALID_REPO_NAME", message: "Invalid repository name." }, 400);
  }
  if (!(await repoOwnedByWorkspace(c.env.DB, auth.workspaceId, repoName))) {
    return c.json({ error: "not_found", message: "Repository not found." }, 404);
  }

  const body = await c.req
    .json<{ drive_id?: string; message?: string; branch?: string }>()
    .catch(() => ({} as { drive_id?: string; message?: string; branch?: string }));

  let drive = null;
  if (body.drive_id) {
    drive = await resolveDrive(c.env.DB, auth.workspaceId, body.drive_id);
    if (!drive) {
      return c.json({ error: "not_found", message: "Specified drive not found." }, 404);
    }
  } else {
    const link = await c.env.DB.prepare(
      "SELECT drive_id FROM artifact_links WHERE repo_name = ? AND workspace_id = ?"
    )
      .bind(repoName, auth.workspaceId)
      .first<{ drive_id: string | null }>();
    if (link?.drive_id) {
      drive = await resolveDrive(c.env.DB, auth.workspaceId, link.drive_id);
    }
    if (!drive) {
      drive = await resolveDrive(c.env.DB, auth.workspaceId, "default");
    }
  }

  if (!drive) {
    return c.json(
      { error: "no_linked_drive", message: "No linked or default drive found for this repository." },
      400
    );
  }

  if (auth.tokenType === "sandbox_token" && auth.scopedDriveId && auth.scopedDriveId !== drive.id) {
    return c.json(
      { error: "scope_denied", message: "Sandbox token is not scoped to this drive." },
      403
    );
  }

  let fileRows: FileRecord[];
  if (auth.tokenType === "sandbox_token" && auth.scopedFolderPrefix) {
    const prefix = auth.scopedFolderPrefix;
    const res = await c.env.DB.prepare(
      `SELECT * FROM files
       WHERE drive_id = ? AND deleted_at IS NULL AND (path = ? OR path LIKE ?)
       ORDER BY path ASC
       LIMIT ?`
    )
      .bind(drive.id, prefix, `${prefix}/%`, MAX_GIT_SYNC_FILES)
      .all<FileRecord>();
    fileRows = res.results;
  } else {
    const res = await c.env.DB.prepare(
      `SELECT * FROM files
       WHERE drive_id = ? AND deleted_at IS NULL
       ORDER BY path ASC
       LIMIT ?`
    )
      .bind(drive.id, MAX_GIT_SYNC_FILES)
      .all<FileRecord>();
    fileRows = res.results;
  }

  if (fileRows.length === 0) {
    return c.json(
      { error: "no_files", message: "No active files found in the drive to sync." },
      400
    );
  }

  const encoder = new TextEncoder();
  const filesToCommit: CommitArtifactsFile[] = [];
  const r2PointerPaths: string[] = [];

  for (const row of fileRows) {
    let normPath: string;
    try {
      normPath = normalizePath(row.path);
    } catch {
      continue;
    }
    if (normPath.split("/").includes(".git")) continue;

    if (row.size_bytes > MAX_GIT_SYNC_BLOB_BYTES) {
      const pointer = {
        schema: "opendrive.r2-pointer/v1",
        drive_id: drive.id,
        document_id: row.document_id,
        path: normPath,
        revision: row.revision,
        size_bytes: row.size_bytes,
        sha256: row.sha256,
        format: row.format,
        r2_key: row.r2_key,
        updated_at: row.updated_at,
      };
      filesToCommit.push({
        path: `${normPath}.r2-pointer.json`,
        content: encoder.encode(`${JSON.stringify(pointer, null, 2)}\n`),
      });
      r2PointerPaths.push(normPath);
      continue;
    }

    const obj = await c.env.BLOBS.get(row.r2_key);
    if (!obj) continue;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    if (bytes.byteLength > MAX_GIT_SYNC_BLOB_BYTES) {
      const pointer = {
        schema: "opendrive.r2-pointer/v1",
        drive_id: drive.id,
        document_id: row.document_id,
        path: normPath,
        revision: row.revision,
        size_bytes: bytes.byteLength,
        sha256: row.sha256,
        format: row.format,
        r2_key: row.r2_key,
        updated_at: row.updated_at,
      };
      filesToCommit.push({
        path: `${normPath}.r2-pointer.json`,
        content: encoder.encode(`${JSON.stringify(pointer, null, 2)}\n`),
      });
      r2PointerPaths.push(normPath);
      continue;
    }

    filesToCommit.push({ path: normPath, content: bytes });
  }

  if (filesToCommit.length === 0) {
    return c.json(
      { error: "no_files", message: "No readable file blobs found in R2 to commit." },
      400
    );
  }

  const commitMessage =
    (body.message || "").trim() ||
    `Sync ${filesToCommit.length} file(s) from OpenDrive (${drive.slug})`;

  try {
    const result = await commitFilesToArtifactsRepo({
      env: c.env,
      repoName,
      files: filesToCommit,
      message: commitMessage,
      authorName: auth.actor,
      branch: body.branch,
    });

    await recordAudit(c.env.DB, auth, "artifacts.sync_drive", drive.id, repoName, {
      sha: result.sha,
      branch: result.branch,
      files_committed: result.files_committed,
      r2_pointers: r2PointerPaths.length,
    });

    try {
      const stub = c.env.DRIVE_COORDINATOR.getByName(drive.id);
      await stub.publishEvent({
        type: "artifact.pushed",
        drive_id: drive.id,
        document_id: repoName,
        path: repoName,
        revision: 0,
        actor: auth.actor,
        meta: {
          repo_name: repoName,
          branch: result.branch,
          sha: result.sha,
          files_committed: result.files_committed,
          r2_pointers: r2PointerPaths.length,
        },
      });
    } catch {
      // Non-fatal if DO broadcast fails
    }

    return c.json({
      committed: true,
      sha: result.sha,
      branch: result.branch,
      files_committed: result.files_committed,
      r2_pointers: r2PointerPaths.length,
      r2_pointer_paths: r2PointerPaths,
      drive_id: drive.id,
      remote: result.remote,
    });
  } catch (err) {
    return handleArtifactsError(c, err);
  }
});

// ---------------------------------------------------------------------------
// POST /v1/artifacts/repos/:name/commit — Commit & push text files directly
// ---------------------------------------------------------------------------
artifactRoutes.post("/repos/:name/commit", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const auth = c.get("auth");
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }

  const repoName = validateRepoName(c.req.param("name") || "");
  if (!repoName) {
    return c.json({ error: "INVALID_REPO_NAME", message: "Invalid repository name." }, 400);
  }
  if (!(await repoOwnedByWorkspace(c.env.DB, auth.workspaceId, repoName))) {
    return c.json({ error: "not_found", message: "Repository not found." }, 404);
  }

  const body = await c.req
    .json<{
      message?: string;
      files?: Array<{ path?: string; content?: string }>;
      branch?: string;
      author_name?: string;
      author_email?: string;
    }>()
    .catch(() => ({} as {
      message?: string;
      files?: Array<{ path?: string; content?: string }>;
      branch?: string;
      author_name?: string;
      author_email?: string;
    }));

  const message = (body.message || "").trim();
  if (!message) {
    return c.json({ error: "INVALID_INPUT", message: "Commit message is required." }, 400);
  }

  if (!Array.isArray(body.files) || body.files.length === 0) {
    return c.json(
      { error: "INVALID_INPUT", message: "At least one file ({ path, content }) is required." },
      400
    );
  }
  if (body.files.length > MAX_GIT_SYNC_FILES) {
    return c.json(
      { error: "INVALID_INPUT", message: `At most ${MAX_GIT_SYNC_FILES} files per commit.` },
      400
    );
  }

  const encoder = new TextEncoder();
  const encodedFiles: CommitArtifactsFile[] = [];

  for (const item of body.files) {
    if (!item || typeof item.path !== "string" || typeof item.content !== "string") {
      return c.json(
        { error: "INVALID_INPUT", message: "Each file entry must have string 'path' and 'content'." },
        400
      );
    }
    let normPath: string;
    try {
      normPath = normalizePath(item.path);
    } catch {
      return c.json({ error: "INVALID_INPUT", message: `Invalid file path: '${item.path}'.` }, 400);
    }
    if (normPath.split("/").includes(".git")) {
      return c.json(
        { error: "INVALID_INPUT", message: `Cannot commit files inside .git: '${item.path}'.` },
        400
      );
    }
    const bytes = encoder.encode(item.content);
    if (bytes.byteLength > MAX_GIT_SYNC_BLOB_BYTES) {
      return c.json(
        { error: "INVALID_INPUT", message: `File '${normPath}' exceeds the 5 MB direct commit limit.` },
        413
      );
    }
    encodedFiles.push({ path: normPath, content: bytes });
  }

  try {
    const result = await commitFilesToArtifactsRepo({
      env: c.env,
      repoName,
      files: encodedFiles,
      message,
      authorName: body.author_name?.trim() || auth.actor,
      authorEmail: body.author_email?.trim(),
      branch: body.branch,
    });

    await recordAudit(c.env.DB, auth, "artifacts.commit", null, repoName, {
      sha: result.sha,
      branch: result.branch,
      files_committed: result.files_committed,
    });

    return c.json(
      {
        committed: true,
        sha: result.sha,
        branch: result.branch,
        files_committed: result.files_committed,
        remote: result.remote,
      },
      201
    );
  } catch (err) {
    return handleArtifactsError(c, err);
  }
});

// ---------------------------------------------------------------------------
// DELETE /v1/artifacts/repos/:name — Delete repository & D1 link
// ---------------------------------------------------------------------------
artifactRoutes.delete("/repos/:name", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const auth = c.get("auth");
  if (!canWrite(auth) || auth.tokenType === "sandbox_token") {
    return c.json(
      { error: "forbidden", message: "Deleting repositories requires a non-sandbox write API key." },
      403
    );
  }

  const repoName = validateRepoName(c.req.param("name") || "");
  if (!repoName) {
    return c.json({ error: "INVALID_REPO_NAME", message: "Invalid repository name." }, 400);
  }
  if (!(await repoOwnedByWorkspace(c.env.DB, auth.workspaceId, repoName))) {
    return c.json({ error: "not_found", message: "Repository not found." }, 404);
  }

  try {
    const deleted = await artifacts.delete(repoName);
    await c.env.DB.prepare("DELETE FROM artifact_links WHERE repo_name = ? AND workspace_id = ?")
      .bind(repoName, auth.workspaceId)
      .run();

    await recordAudit(c.env.DB, auth, "artifacts.delete", null, repoName, { deleted });
    return c.json({ deleted, name: repoName });
  } catch (err) {
    return handleArtifactsError(c, err);
  }
});

// ---------------------------------------------------------------------------
// GET /v1/artifacts/proposals — List Agent PR proposals
// ---------------------------------------------------------------------------
artifactRoutes.get("/proposals", async (c) => {
  const auth = c.get("auth");
  const status = c.req.query("status");

  let rows;
  if (status && ["open", "merged", "closed"].includes(status)) {
    rows = await c.env.DB.prepare(
      `SELECT * FROM artifact_proposals
       WHERE workspace_id = ? AND status = ?
       ORDER BY updated_at DESC LIMIT 100`
    )
      .bind(auth.workspaceId, status)
      .all<ArtifactProposalRow>();
  } else {
    rows = await c.env.DB.prepare(
      `SELECT * FROM artifact_proposals
       WHERE workspace_id = ?
       ORDER BY updated_at DESC LIMIT 100`
    )
      .bind(auth.workspaceId)
      .all<ArtifactProposalRow>();
  }

  return c.json({
    proposals: rows.results.map(formatProposal),
  });
});

// ---------------------------------------------------------------------------
// POST /v1/artifacts/proposals/:id/comment — Add review comment to proposal
// ---------------------------------------------------------------------------
artifactRoutes.post("/proposals/:id/comment", async (c) => {
  const auth = c.get("auth");
  const id = c.req.param("id");
  const body = await c.req.json<{ body?: string }>();
  const text = (body.body || "").trim();
  if (!text) {
    return c.json({ error: "bad_request", message: "Comment body is required." }, 400);
  }

  const row = await c.env.DB.prepare(
    "SELECT * FROM artifact_proposals WHERE id = ? AND workspace_id = ?"
  )
    .bind(id, auth.workspaceId)
    .first<ArtifactProposalRow>();

  if (!row) {
    return c.json({ error: "not_found", message: "Proposal not found." }, 404);
  }

  const formatted = formatProposal(row);
  const now = new Date().toISOString();
  const comment: ProposalComment = {
    id: `pc_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
    actor: auth.actor,
    body: text.slice(0, 4000),
    created_at: now,
  };
  const nextComments = [...formatted.comments, comment];

  await c.env.DB.prepare(
    "UPDATE artifact_proposals SET comments_json = ?, updated_at = ? WHERE id = ?"
  )
    .bind(JSON.stringify(nextComments), now, id)
    .run();

  return c.json({
    proposal: {
      ...formatted,
      comments: nextComments,
      updated_at: now,
    },
  });
});

// ---------------------------------------------------------------------------
// POST /v1/artifacts/proposals/:id/sandbox-check — Inspect fork commits & files
// ---------------------------------------------------------------------------
artifactRoutes.post("/proposals/:id/sandbox-check", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const auth = c.get("auth");
  const id = c.req.param("id");

  const row = await c.env.DB.prepare(
    "SELECT * FROM artifact_proposals WHERE id = ? AND workspace_id = ?"
  )
    .bind(id, auth.workspaceId)
    .first<ArtifactProposalRow>();

  if (!row) {
    return c.json({ error: "not_found", message: "Proposal not found." }, 404);
  }

  const logs: string[] = [];
  let failed = false;

  try {
    await withRepo(artifacts, row.fork_repo, async (repo) => {
      const commits = await repo.log({ limit: 20 });
      if (commits.length === 0) {
        logs.push("[WARN] No commits found on fork repository yet.");
        return;
      }

      logs.push(
        `[OK] Verified ${commits.length} commit(s). HEAD=${commits[0].hash.slice(0, 10)} ("${commits[0].message.split("\n")[0]}")`
      );

      const treeFiles = await walkTreeFiles(repo, commits[0].treeHash, "", 50);
      logs.push(`[INFO] Inspecting ${treeFiles.length} file(s) from HEAD tree...`);

      let secretCount = 0;
      let syntaxErrors = 0;

      for (const entry of treeFiles) {
        const inferred = inferMimeAndBinary(entry.path);
        if (inferred.isBinary) continue;

        const blob = await repo.readFile({ ref: "HEAD", path: entry.path });
        if (!blob || blob.size > 262_144) continue;
        const text = await blob.text();

        const secrets = scanForSecretsAndPii(text);
        if (secrets.length > 0) {
          failed = true;
          secretCount += secrets.length;
          for (const f of secrets.slice(0, 5)) {
            logs.push(`[FAIL] Secret/PII detected in ${entry.path}:${f.line} (${f.rule})`);
          }
        }

        const lower = entry.path.toLowerCase();
        if (lower.endsWith(".json")) {
          try {
            JSON.parse(text);
          } catch (e) {
            failed = true;
            syntaxErrors++;
            logs.push(
              `[FAIL] Invalid JSON in ${entry.path}: ${e instanceof Error ? e.message : String(e)}`
            );
          }
        } else if (lower.endsWith(".yaml") || lower.endsWith(".yml")) {
          const yamlErr = validateBasicYaml(text);
          if (yamlErr) {
            failed = true;
            syntaxErrors++;
            logs.push(`[FAIL] YAML check failed in ${entry.path}: ${yamlErr}`);
          }
        }
      }

      if (secretCount === 0) {
        logs.push("[OK] Secrets & PII scan clean.");
      }
      if (syntaxErrors === 0) {
        logs.push("[OK] JSON/YAML syntax checks passed.");
      }
    });
  } catch (err) {
    failed = true;
    const code = getArtifactsErrorCode(err);
    logs.push(
      `[FAIL] Unable to inspect fork '${row.fork_repo}'${code ? ` (${code})` : ""}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const sandboxStatus: "passed" | "failed" = failed ? "failed" : "passed";
  const sandboxOutput = logs.join("\n");
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    `UPDATE artifact_proposals
     SET sandbox_status = ?, sandbox_output = ?, updated_at = ?
     WHERE id = ?`
  )
    .bind(sandboxStatus, sandboxOutput, now, id)
    .run();

  const updated = await c.env.DB.prepare("SELECT * FROM artifact_proposals WHERE id = ?")
    .bind(id)
    .first<ArtifactProposalRow>();

  return c.json({
    proposal: updated ? formatProposal(updated) : null,
  });
});

// ---------------------------------------------------------------------------
// POST /v1/artifacts/proposals/:id/merge — Sync fork HEAD files to linked drive & mark merged
// ---------------------------------------------------------------------------
artifactRoutes.post("/proposals/:id/merge", async (c) => {
  const artifacts = ensureArtifactsBinding(c);
  if (!artifacts) {
    return c.json(
      { error: "artifacts_unavailable", message: "Cloudflare Artifacts binding is not configured." },
      503
    );
  }

  const auth = c.get("auth");
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }
  // Merging writes the fork's whole tree into the drive, bypassing folder
  // scope, protected agent files, ACLs and locks. Agents (sandbox tokens)
  // may open proposals; only a workspace API key may merge them.
  if (auth.tokenType === "sandbox_token") {
    return c.json(
      { error: "forbidden", message: "Sandbox tokens cannot merge proposals; ask a workspace member to review and merge." },
      403
    );
  }

  const id = c.req.param("id");
  const body = await c.req
    .json<{ revoke_tokens?: boolean }>()
    .catch(() => ({} as { revoke_tokens?: boolean }));

  const row = await c.env.DB.prepare(
    "SELECT * FROM artifact_proposals WHERE id = ? AND workspace_id = ?"
  )
    .bind(id, auth.workspaceId)
    .first<ArtifactProposalRow>();

  if (!row) {
    return c.json({ error: "not_found", message: "Proposal not found." }, 404);
  }
  if (row.status !== "open") {
    return c.json({ error: "conflict", message: `Proposal is already ${row.status}.` }, 409);
  }

  const syncedFiles: string[] = [];
  let revokedTokens = 0;

  try {
    await withRepo(artifacts, row.fork_repo, async (repo) => {
      if (row.drive_id) {
        const commits = await repo.log({ limit: 1 });
        if (commits.length > 0) {
          const treeFiles = await walkTreeFiles(repo, commits[0].treeHash, "", 50);
          const stub = c.env.DRIVE_COORDINATOR.getByName(row.drive_id);

          for (const entry of treeFiles) {
            let normPath: string;
            try {
              normPath = normalizePath(entry.path);
            } catch {
              continue;
            }

            const blob = await repo.readFile({ ref: "HEAD", path: entry.path });
            if (!blob || blob.size > 1_048_576) continue;

            const bytes = new Uint8Array(await blob.arrayBuffer());
            const { format, isBinary } = inferMimeAndBinary(normPath, blob.type || undefined);
            const { folderId, filename } = splitPath(normPath);
            const hash = await sha256Hex(bytes);
            const now = new Date().toISOString();

            const existing = await c.env.DB.prepare(
              "SELECT * FROM files WHERE drive_id = ? AND path = ? AND deleted_at IS NULL"
            )
              .bind(row.drive_id, normPath)
              .first<FileRecord>();

            const docId = existing
              ? existing.document_id
              : `doc_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

            const claim = await stub.claimRevision({
              documentId: docId,
              allowStale: true,
              knownRevision: existing?.revision ?? 0,
            });
            const rev = claim.nextRevision;
            const r2Key = `drives/${row.drive_id}/docs/${docId}/r${rev}`;

            await c.env.BLOBS.put(r2Key, bytes, {
              httpMetadata: { contentType: format },
              customMetadata: { document_id: docId, revision: String(rev), sha256: hash },
            });

            if (existing) {
              await c.env.DB.batch([
                c.env.DB.prepare(
                  `UPDATE files
                   SET format = ?, is_binary = ?, size_bytes = ?, revision = ?, sha256 = ?, r2_key = ?, updated_at = ?
                   WHERE document_id = ?`
                ).bind(format, isBinary ? 1 : 0, bytes.byteLength, rev, hash, r2Key, now, docId),
                c.env.DB.prepare(
                  `INSERT INTO file_revisions
                   (id, document_id, drive_id, revision, size_bytes, sha256, r2_key, actor, summary, merged_from_revision, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
                ).bind(
                  crypto.randomUUID(),
                  docId,
                  row.drive_id,
                  rev,
                  bytes.byteLength,
                  hash,
                  r2Key,
                  auth.actor,
                  `merged proposal ${row.id} from ${row.fork_repo}`,
                  now
                ),
              ]);
            } else {
              await c.env.DB.batch([
                c.env.DB.prepare(
                  `INSERT INTO files
                   (document_id, drive_id, path, filename, folder_id, format, is_binary, size_bytes, revision, sha256, r2_key, external_id, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
                ).bind(
                  docId,
                  row.drive_id,
                  normPath,
                  filename,
                  folderId,
                  format,
                  isBinary ? 1 : 0,
                  bytes.byteLength,
                  rev,
                  hash,
                  r2Key,
                  now,
                  now
                ),
                c.env.DB.prepare(
                  `INSERT INTO file_revisions
                   (id, document_id, drive_id, revision, size_bytes, sha256, r2_key, actor, summary, merged_from_revision, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
                ).bind(
                  crypto.randomUUID(),
                  docId,
                  row.drive_id,
                  rev,
                  bytes.byteLength,
                  hash,
                  r2Key,
                  auth.actor,
                  `merged proposal ${row.id} from ${row.fork_repo}`,
                  now
                ),
              ]);
            }

            await stub.publishEvent({
              type: existing ? "file.updated" : "file.created",
              drive_id: row.drive_id,
              document_id: docId,
              path: normPath,
              revision: rev,
              actor: auth.actor,
              meta: { proposal_id: row.id, fork_repo: row.fork_repo },
            });

            const textContent = !isBinary ? new TextDecoder().decode(bytes) : undefined;
            const outlineJson =
              textContent !== undefined
                ? JSON.stringify(extractOutline(normPath, textContent).symbols)
                : "[]";

            await stub.indexHotFile({
              documentId: docId,
              path: normPath,
              revision: rev,
              sizeBytes: bytes.byteLength,
              content: textContent,
              isDirty: false,
              outlineJson,
            });

            const updatedFile = await c.env.DB.prepare("SELECT * FROM files WHERE document_id = ?")
              .bind(docId)
              .first<FileRecord>();
            if (updatedFile) {
              runInBackground(c, postWriteIndexing(c.env, row.drive_id, updatedFile, bytes));
            }

            syncedFiles.push(normPath);
          }
        }
      }

      if (body.revoke_tokens) {
        const tokens = await repo.listTokens();
        for (const t of tokens.tokens) {
          if (t.state === "active") {
            const ok = await repo.revokeToken(t.id);
            if (ok) revokedTokens++;
          }
        }
      }
    });
  } catch (err) {
    return handleArtifactsError(c, err);
  }

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    "UPDATE artifact_proposals SET status = 'merged', updated_at = ? WHERE id = ?"
  )
    .bind(now, id)
    .run();

  await recordAudit(c.env.DB, auth, "artifacts.proposal.merge", row.drive_id, id, {
    source_repo: row.source_repo,
    fork_repo: row.fork_repo,
    synced_files_count: syncedFiles.length,
    revoked_tokens: revokedTokens,
  });

  const updated = await c.env.DB.prepare("SELECT * FROM artifact_proposals WHERE id = ?")
    .bind(id)
    .first<ArtifactProposalRow>();

  return c.json({
    proposal: updated ? formatProposal(updated) : null,
    synced_files: syncedFiles,
    revoked_tokens: revokedTokens,
  });
});

// ---------------------------------------------------------------------------
// POST /v1/artifacts/proposals/:id/close — Close proposal without merging
// ---------------------------------------------------------------------------
artifactRoutes.post("/proposals/:id/close", async (c) => {
  const auth = c.get("auth");
  if (!canWrite(auth)) {
    return c.json({ error: "read_only", message: "Token does not have write permissions." }, 403);
  }

  const id = c.req.param("id");
  const row = await c.env.DB.prepare(
    "SELECT * FROM artifact_proposals WHERE id = ? AND workspace_id = ?"
  )
    .bind(id, auth.workspaceId)
    .first<ArtifactProposalRow>();

  if (!row) {
    return c.json({ error: "not_found", message: "Proposal not found." }, 404);
  }

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    "UPDATE artifact_proposals SET status = 'closed', updated_at = ? WHERE id = ?"
  )
    .bind(now, id)
    .run();

  await recordAudit(c.env.DB, auth, "artifacts.proposal.close", row.drive_id, id, {
    fork_repo: row.fork_repo,
  });

  const updated = await c.env.DB.prepare("SELECT * FROM artifact_proposals WHERE id = ?")
    .bind(id)
    .first<ArtifactProposalRow>();

  return c.json({
    proposal: updated ? formatProposal(updated) : null,
  });
});

// ---------------------------------------------------------------------------
// POST /v1/artifacts/events — Push-event hook broadcasting to DriveCoordinator
// ---------------------------------------------------------------------------
artifactRoutes.post("/events", async (c) => {
  const auth = c.get("auth");
  const body = await c.req
    .json<{
      repo_name?: string;
      repository?: string | { name?: string };
      ref?: string;
      drive_id?: string;
      commits?: unknown[];
      actor?: string;
    }>()
    .catch(() => ({} as {
      repo_name?: string;
      repository?: string | { name?: string };
      ref?: string;
      drive_id?: string;
      commits?: unknown[];
      actor?: string;
    }));

  const repoName =
    body.repo_name ||
    (typeof body.repository === "string" ? body.repository : body.repository?.name) ||
    "";

  let targetDriveId: string | null = null;
  if (body.drive_id) {
    const drive = await resolveDrive(c.env.DB, auth.workspaceId, body.drive_id);
    targetDriveId = drive?.id ?? null;
  }
  if (!targetDriveId && repoName) {
    const link = await c.env.DB.prepare(
      "SELECT drive_id FROM artifact_links WHERE repo_name = ? AND workspace_id = ?"
    )
      .bind(repoName, auth.workspaceId)
      .first<{ drive_id: string | null }>();
    targetDriveId = link?.drive_id ?? null;
  }

  if (targetDriveId) {
    const stub = c.env.DRIVE_COORDINATOR.getByName(targetDriveId);
    await stub.publishEvent({
      type: "artifact.pushed",
      drive_id: targetDriveId,
      document_id: repoName || "artifact",
      path: repoName || "artifact",
      revision: 0,
      actor: body.actor || auth.actor,
      meta: {
        repo_name: repoName,
        ref: body.ref ?? "HEAD",
        commit_count: Array.isArray(body.commits) ? body.commits.length : 0,
      },
    });
  }

  return c.json({
    ok: true,
    repo_name: repoName,
    drive_id: targetDriveId,
    broadcasted: Boolean(targetDriveId),
  });
});
