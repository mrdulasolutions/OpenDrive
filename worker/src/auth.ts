import type { ApiKeyRole, AuthContext } from "./types";

const PROTECTED_EXACT_FILENAMES = new Set([
  "agents.md",
  "claude.md",
  "gemini.md",
  "codex.md",
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
  ".aider.conf.yml",
]);

const PROTECTED_SEGMENT_PATTERNS = [
  /(?:^|\/)\.cursor\//,
  /(?:^|\/)\.grok\//,
  /(?:^|\/)\.claude\//,
  /(?:^|\/)\.gemini\//,
  /(?:^|\/)\.codex\//,
  /(?:^|\/)\.hermes\//,
  /(?:^|\/)\.openclaw\//,
  /(?:^|\/)\.opencode\//,
  /(?:^|\/)\.github\/workflows\//,
  /(?:^|\/)\.github\/copilot-instructions\.md$/,
];

/**
 * Returns true if the given path is an agent instruction or policy file
 * at ANY directory depth that sandbox tokens must treat as strictly read-only.
 */
export function isProtectedAgentFile(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  for (const rx of PROTECTED_SEGMENT_PATTERNS) {
    if (rx.test(normalized)) {
      return true;
    }
  }
  const filename = normalized.includes("/")
    ? normalized.slice(normalized.lastIndexOf("/") + 1)
    : normalized;
  return PROTECTED_EXACT_FILENAMES.has(filename);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function generateSecretToken(prefix: "od_key" | "od_sbx"): {
  token: string;
  displayPrefix: string;
} {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const encoded = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const token = `${prefix}_${encoded}`;
  return {
    token,
    displayPrefix: token.slice(0, 14),
  };
}

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("Authorization");
  if (auth && auth.startsWith("Bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const apiKeyHeader = request.headers.get("X-API-Key");
  if (apiKeyHeader && apiKeyHeader.trim()) {
    return apiKeyHeader.trim();
  }
  return null;
}

export async function authenticateRequest(
  request: Request,
  db: D1Database
): Promise<AuthContext | null> {
  const rawToken = extractBearerToken(request);
  if (!rawToken) return null;

  return lookupCredential(db, { hash: await sha256Hex(rawToken) }, rawToken.startsWith("od_sbx_"));
}

// ID lookup is internal only, after validating a browser ticket or OAuth grant.
export async function lookupCredential(
  db: D1Database, lookup: { hash: string } | { id: string }, sandbox: boolean
): Promise<AuthContext | null> {
  const nowIso = new Date().toISOString();
  const byHash = "hash" in lookup;
  const value = byHash ? lookup.hash : lookup.id;
  if (sandbox) {
    const row = await db
      .prepare(
        `SELECT s.*, k.role AS issuer_role
         FROM sandbox_tokens s LEFT JOIN sandbox_issuers i ON i.token_id=s.id
         LEFT JOIN api_keys k ON k.id=i.key_id AND k.workspace_id=s.workspace_id
         WHERE s.${byHash ? "token_hash" : "id"} = ?
           AND (i.key_id IS NULL OR (k.id IS NOT NULL AND k.revoked_at IS NULL
                AND (s.access='read' OR k.role IN ('read_write','admin'))))`
      )
      .bind(value)
      .first<{
        id: string;
        workspace_id: string;
        drive_id: string;
        folder_prefix: string;
        name: string;
        token_hash: string;
        access: "read" | "read_write";
        ttl_seconds: number;
        created_by: string;
        issuer_role: ApiKeyRole | null;
        expires_at: string;
        revoked_at: string | null;
      }>();

    if (!row || (byHash && !constantTimeEqualHex(row.token_hash, value))) return null;
    if (row.revoked_at) return null;
    // Existing D1 installations require a non-null text value. Only this
    // explicit pair means unlimited. Reject malformed dates on timed passes.
    const unlimited = row.ttl_seconds === 0 && row.expires_at === "";
    if (!unlimited && !(Date.parse(row.expires_at) > Date.now())) return null;

    // Best-effort last_used_at update
    await db
      .prepare("UPDATE sandbox_tokens SET last_used_at = ? WHERE id = ?")
      .bind(nowIso, row.id)
      .run();

    return {
      tokenType: "sandbox_token",
      tokenId: row.id,
      actor: `sandbox:${row.name || row.id.slice(0, 8)}`,
      workspaceId: row.workspace_id,
      role: row.access,
      scopedDriveId: row.drive_id,
      scopedFolderPrefix: row.folder_prefix,
      issuer: { actor: row.created_by, role: row.issuer_role ?? row.access },
      expiresAt: unlimited ? undefined : row.expires_at,
    };
  }

  const keyRow = await db
    .prepare(
      `SELECT id, workspace_id, name, key_hash, role, revoked_at
       FROM api_keys WHERE ${byHash ? "key_hash" : "id"} = ?`
    )
    .bind(value)
    .first<{
      id: string;
      workspace_id: string;
      name: string;
      key_hash: string;
      role: ApiKeyRole;
      revoked_at: string | null;
    }>();

  if (!keyRow || (byHash && !constantTimeEqualHex(keyRow.key_hash, value))) return null;
  if (keyRow.revoked_at) return null;

  await db
    .prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?")
    .bind(nowIso, keyRow.id)
    .run();

  return {
    tokenType: "api_key",
    tokenId: keyRow.id,
    actor: `key:${keyRow.name}`,
    workspaceId: keyRow.workspace_id,
    role: keyRow.role,
  };
}

export function canWrite(auth: AuthContext): boolean {
  return auth.role === "read_write" || auth.role === "admin";
}

export function canAdmin(auth: AuthContext): boolean {
  return auth.tokenType === "api_key" && auth.role === "admin";
}

export function checkDriveScope(auth: AuthContext, driveId: string): boolean {
  if (auth.tokenType === "sandbox_token" && auth.scopedDriveId !== driveId) {
    return false;
  }
  return true;
}

export function checkPathScope(auth: AuthContext, path: string): boolean {
  if (auth.tokenType !== "sandbox_token") return true;
  const prefix = auth.scopedFolderPrefix || "";
  if (!prefix) return true;
  return path === prefix || path.startsWith(`${prefix}/`);
}

export function checkSandboxWriteAllowed(
  auth: AuthContext,
  driveId: string,
  path: string
): { allowed: true } | { allowed: false; code: string; message: string } {
  if (!canWrite(auth)) {
    return {
      allowed: false,
      code: "read_only",
      message: "Token does not have write permissions.",
    };
  }
  if (!checkDriveScope(auth, driveId)) {
    return {
      allowed: false,
      code: "scope_denied",
      message: `Sandbox token is scoped to drive ${auth.scopedDriveId}.`,
    };
  }
  if (!checkPathScope(auth, path)) {
    return {
      allowed: false,
      code: "scope_denied",
      message: `Sandbox token is restricted to folder '${auth.scopedFolderPrefix}'.`,
    };
  }
  if (auth.tokenType === "sandbox_token" && isProtectedAgentFile(path)) {
    return {
      allowed: false,
      code: "protected_file",
      message: `Path '${path}' is a protected agent instruction file and is read-only for sandbox tokens.`,
    };
  }
  return { allowed: true };
}
