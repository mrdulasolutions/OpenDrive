import { DurableObject } from "cloudflare:workers";
import { compileGlob } from "./glob";
import type { OutlineSymbol } from "./outline";
import type { DriveEvent } from "./types";

type EventRow = {
  seq: number;
  type: DriveEvent["type"];
  drive_id: string;
  document_id: string;
  path: string;
  revision: number;
  actor: string;
  timestamp: string;
  meta_json: string;
};

type FffFileRow = {
  path: string;
  document_id: string;
  size_bytes: number;
  revision: number;
  frecency: number;
  last_touched_ms: number;
  is_dirty: number;
  outline_json: string;
};

type CommentRow = {
  id: string;
  drive_id: string;
  path: string;
  start_line: number;
  end_line: number;
  status: string;
  messages_json: string;
  suggested_diff: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
};

export interface CommentMessage {
  id: string;
  actor: string;
  body: string;
  mentions: string[];
  suggested_diff: string | null;
  created_at: string;
}

export interface CommentThreadDTO {
  id: string;
  drive_id: string;
  path: string;
  start_line: number;
  end_line: number;
  status: "open" | "resolved";
  messages: CommentMessage[];
  suggested_diff: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface PresenceEntryDTO {
  actor: string;
  path: string;
  line: number;
  status: string;
  intent: string;
  updated_at: string;
}

export type BlackboardValue =
  | string
  | number
  | boolean
  | null
  | Array<string | number | boolean | null | Record<string, string | number | boolean | null>>
  | Record<string, string | number | boolean | null | Array<string | number | boolean | null>>;

export interface BlackboardEntryDTO {
  key: string;
  category: string;
  value: BlackboardValue;
  updated_by: string;
  updated_at: string;
}

export interface FuzzyFileMatch {
  path: string;
  document_id: string;
  revision: number;
  size_bytes: number;
  score: number;
  frecency: number;
  is_dirty: boolean;
}

export interface MultiGrepMatch {
  document_id: string;
  path: string;
  line_number: number;
  line: string;
  matched_query: string;
  enclosing_symbol: { name: string; kind: string; line: number } | null;
  context_before: Array<{ line_number: number; text: string }>;
  context_after: Array<{ line_number: number; text: string }>;
  frecency: number;
}

const PRESENCE_TTL_MS = 90_000;
const HOT_TEXT_MAX_CHARS = 65_536;

function extractMentionsFromBody(body: string, extra?: string[]): string[] {
  const found = new Set<string>();
  const rx = /@([A-Za-z0-9._:-]{2,64})/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(body)) !== null) {
    found.add(m[1]);
  }
  if (extra) {
    for (const item of extra) {
      const cleaned = item.replace(/^@/, "").trim();
      if (cleaned) found.add(cleaned);
    }
  }
  return Array.from(found);
}

function safeParseOutline(outlineJson: string): OutlineSymbol[] {
  try {
    const parsed: unknown = JSON.parse(outlineJson);
    return Array.isArray(parsed) ? (parsed as OutlineSymbol[]) : [];
  } catch {
    return [];
  }
}

function buildBigrams(s: string): Map<string, number> {
  const map = new Map<string, number>();
  if (s.length < 2) return map;
  for (let i = 0; i < s.length - 1; i++) {
    const bg = s.slice(i, i + 2);
    map.set(bg, (map.get(bg) ?? 0) + 1);
  }
  return map;
}

function bigramDice(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) {
    return a.length > 0 && b.includes(a) ? 0.5 : 0;
  }
  const mapA = buildBigrams(a);
  const mapB = buildBigrams(b);
  let overlap = 0;
  for (const [bg, countA] of mapA) {
    const countB = mapB.get(bg) ?? 0;
    overlap += Math.min(countA, countB);
  }
  const total = a.length - 1 + (b.length - 1);
  return total > 0 ? (2 * overlap) / total : 0;
}

function subsequenceScore(queryLower: string, target: string): number {
  const targetLower = target.toLowerCase();
  if (!queryLower || !targetLower) return 0;

  let qi = 0;
  let score = 0;
  let consecutive = 0;

  for (let ti = 0; ti < targetLower.length && qi < queryLower.length; ti++) {
    if (targetLower[ti] === queryLower[qi]) {
      let pts = 1.0;
      if (ti === 0) {
        pts += 2.0;
      } else {
        const prev = target[ti - 1];
        const curr = target[ti];
        if (prev === "/" || prev === "_" || prev === "-" || prev === "." || prev === " ") {
          pts += 1.8;
        } else if (prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z") {
          pts += 1.5;
        }
      }
      consecutive++;
      if (consecutive > 1) {
        pts += Math.min(consecutive * 0.6, 3.0);
      }
      score += pts;
      qi++;
    } else {
      consecutive = 0;
    }
  }

  if (qi < queryLower.length) return 0;
  // Normalize by query length and slight penalty for very long target paths
  const normalized = score / (queryLower.length * 3.5);
  const tightness = queryLower.length / Math.max(queryLower.length, target.length);
  return Math.min(1.0, normalized * 0.75 + tightness * 0.25);
}

function scoreFuzzyFile(query: string, path: string, frecency: number, isDirty: boolean): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;

  const lowerPath = path.toLowerCase();
  const slash = path.lastIndexOf("/");
  const basename = slash === -1 ? path : path.slice(slash + 1);
  const lowerBase = basename.toLowerCase();

  let baseScore = 0;
  if (lowerBase === q || lowerPath === q) {
    baseScore = 1.0;
  } else if (lowerBase.startsWith(q)) {
    baseScore = 0.92;
  } else if (lowerPath.includes(q)) {
    baseScore = lowerBase.includes(q) ? 0.85 : 0.72;
  } else {
    const subBase = subsequenceScore(q, basename);
    const subPath = subsequenceScore(q, path);
    const diceBase = bigramDice(q, lowerBase);
    const dicePath = bigramDice(q, lowerPath);
    baseScore = Math.max(subBase * 0.9, subPath * 0.78, diceBase * 0.75, dicePath * 0.6);
  }

  if (baseScore <= 0.14) return 0;

  const frecencyMultiplier = 1 + Math.min(1.5, Math.log1p(Math.max(0, frecency)) * 0.25);
  const dirtyBonus = isDirty ? 1.12 : 1.0;
  return Number((baseScore * frecencyMultiplier * dirtyBonus).toFixed(4));
}

function findEnclosingSymbol(symbols: OutlineSymbol[], lineNumber: number): { name: string; kind: string; line: number } | null {
  let best: OutlineSymbol | null = null;
  for (const sym of symbols) {
    if (sym.line <= lineNumber) {
      if (!best || sym.line >= best.line) {
        best = sym;
      }
    }
  }
  return best ? { name: best.name, kind: best.kind, line: best.line } : null;
}

/**
 * DriveCoordinator is a per-drive SQLite-backed Durable Object that provides:
 * 1. Strongly consistent per-document revision serialization (preventing write races).
 * 2. Monotonic change journal (`events`) for polling mounts and clients.
 * 3. Real-time WebSocket Hibernation fan-out to consoles, mounts, and agents.
 * 4. Alarm-scheduled trash expiration cleanup (1-hour restore window).
 * 5. Hot `fff` fuzzy/frecency file & full-text index (zero R2 reads for fast search).
 * 6. Live multiplayer presence, inline `@agent` comments, and shared Swarm Blackboard.
 */
export class DriveCoordinator extends DurableObject<Env> {
  private ftsEnabled = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS doc_revisions (
          document_id TEXT PRIMARY KEY,
          revision INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL,
          drive_id TEXT NOT NULL,
          document_id TEXT NOT NULL,
          path TEXT NOT NULL,
          revision INTEGER NOT NULL,
          actor TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          meta_json TEXT NOT NULL DEFAULT '{}'
        );

        CREATE TABLE IF NOT EXISTS pending_purges (
          document_id TEXT PRIMARY KEY,
          drive_id TEXT NOT NULL,
          path TEXT NOT NULL,
          purge_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS file_leases (
          path TEXT PRIMARY KEY,
          drive_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          intent TEXT NOT NULL DEFAULT '',
          acquired_at TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS fff_files (
          path TEXT PRIMARY KEY,
          document_id TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          revision INTEGER NOT NULL,
          frecency REAL NOT NULL DEFAULT 1.0,
          last_touched_ms INTEGER NOT NULL,
          is_dirty INTEGER NOT NULL DEFAULT 0,
          outline_json TEXT NOT NULL DEFAULT '[]'
        );

        CREATE TABLE IF NOT EXISTS fff_hot_text (
          path TEXT PRIMARY KEY,
          document_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          content TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS comment_threads (
          id TEXT PRIMARY KEY,
          drive_id TEXT NOT NULL,
          path TEXT NOT NULL,
          start_line INTEGER NOT NULL,
          end_line INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          messages_json TEXT NOT NULL DEFAULT '[]',
          suggested_diff TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS swarm_blackboard (
          key TEXT PRIMARY KEY,
          category TEXT NOT NULL DEFAULT 'note',
          value_json TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS live_presence (
          actor TEXT PRIMARY KEY,
          path TEXT NOT NULL DEFAULT '',
          line INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'active',
          intent TEXT NOT NULL DEFAULT '',
          updated_at_ms INTEGER NOT NULL
        );
      `);

      try {
        this.ctx.storage.sql.exec(
          `CREATE VIRTUAL TABLE IF NOT EXISTS fff_fts USING fts5(path, content, tokenize='porter unicode61')`
        );
        this.ftsEnabled = true;
      } catch {
        this.ftsEnabled = false;
      }
    });
  }

  // Authorize current identities in one query per fan-out. An ACL change
  // switches clients to the filtered journal. No live payload goes to an
  // expired session, revoked key or socket from an older Worker version.
  private async activeSockets(sockets: WebSocket[]) {
    type Identity = { driveId: string; keyId: string; sessionHash: string | null };
    const identities = sockets.map((ws) => ws.deserializeAttachment() as Identity | null);
    if (!sockets.length) return [];
    const rows = await this.env.DB.prepare(
      `SELECT j.key AS idx,k.name,k.role,
         EXISTS(SELECT 1 FROM folder_acls WHERE drive_id=d.id) AS filtered
       FROM json_each(?) j
       JOIN api_keys k ON k.id=json_extract(j.value,'$.keyId') AND k.revoked_at IS NULL
       JOIN drives d ON d.id=json_extract(j.value,'$.driveId') AND d.workspace_id=k.workspace_id
       WHERE json_extract(j.value,'$.sessionHash') IS NULL OR EXISTS (
         SELECT 1 FROM browser_sessions s JOIN passkeys p ON p.id=s.passkey_id
         WHERE s.session_hash=json_extract(j.value,'$.sessionHash') AND s.expires_at>? AND p.key_id=k.id
       )`
    ).bind(JSON.stringify(identities), Date.now()).all<{idx: number; name: string; role: string; filtered: number}>();
    const valid = new Map(rows.results.map((row) => [row.idx, row]));
    return sockets.flatMap((ws, i) => {
      const row = valid.get(i);
      if (row && !row.filtered) return [{ws, actor: "key:" + row.name, writable: row.role !== "read"}];
      try {
        if (row || !identities[i]?.keyId) ws.close(4002, "Use the event journal");
        else ws.close(4001, "Sign in again");
      } catch { /* Already closed. */ }
      return [];
    });
  }

  private async broadcastJson(payload: unknown, exclude?: WebSocket): Promise<void> {
    const serialized = JSON.stringify(payload);
    const receivers = this.ctx.getWebSockets().filter((ws) => ws !== exclude);
    // A temporary D1 error must neither leak a broadcast nor fail a committed write.
    const active = await this.activeSockets(receivers).catch(() => []);
    for (const {ws} of active) {
      try {
        ws.send(serialized);
      } catch {
        // Ignore stale sockets; runtime will fire webSocketClose
      }
    }
  }

  private mapCommentRow(r: CommentRow): CommentThreadDTO {
    let messages: CommentMessage[] = [];
    try {
      const parsed: unknown = JSON.parse(r.messages_json);
      if (Array.isArray(parsed)) messages = parsed as CommentMessage[];
    } catch {
      messages = [];
    }
    return {
      id: r.id,
      drive_id: r.drive_id,
      path: r.path,
      start_line: r.start_line,
      end_line: r.end_line,
      status: r.status === "resolved" ? "resolved" : "open",
      messages,
      suggested_diff: r.suggested_diff,
      created_by: r.created_by,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  // -------------------------------------------------------------------------
  // Revision Coordination
  // -------------------------------------------------------------------------

  async claimRevision(params: {
    documentId: string;
    expectedRevision?: number;
    allowStale?: boolean;
    knownRevision?: number;
  }): Promise<{ ok: boolean; currentRevision: number; nextRevision: number }> {
    const existing = this.ctx.storage.sql
      .exec<{ revision: number }>(
        "SELECT revision FROM doc_revisions WHERE document_id = ?",
        params.documentId
      )
      .toArray()[0];

    const current = Math.max(existing?.revision ?? 0, params.knownRevision ?? 0);

    if (
      params.expectedRevision !== undefined &&
      params.expectedRevision !== current &&
      !params.allowStale
    ) {
      return { ok: false, currentRevision: current, nextRevision: current };
    }

    const next = current + 1;
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO doc_revisions (document_id, revision, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(document_id) DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at`,
      params.documentId,
      next,
      now
    );

    return { ok: true, currentRevision: current, nextRevision: next };
  }

  async syncRevision(params: { documentId: string; revision: number }): Promise<void> {
    // Restoring an older snapshot must not reuse a historical revision number.
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO doc_revisions (document_id, revision, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(document_id) DO UPDATE SET revision = MAX(doc_revisions.revision, excluded.revision), updated_at = excluded.updated_at`,
      params.documentId,
      params.revision,
      now
    );
  }

  // -------------------------------------------------------------------------
  // Advisory Leases
  // -------------------------------------------------------------------------

  async acquireLease(params: {
    driveId: string;
    path: string;
    actor: string;
    intent?: string;
    ttlSeconds?: number;
  }): Promise<
    | {
        ok: true;
        lease: {
          path: string;
          actor: string;
          intent: string;
          acquired_at: string;
          expires_at: string;
        };
      }
    | {
        ok: false;
        holder: {
          path: string;
          actor: string;
          intent: string;
          acquired_at: string;
          expires_at: string;
        };
      }
  > {
    const nowMs = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM file_leases WHERE expires_at_ms <= ?", nowMs);

    const existing = this.ctx.storage.sql
      .exec<{
        path: string;
        drive_id: string;
        actor: string;
        intent: string;
        acquired_at: string;
        expires_at_ms: number;
      }>("SELECT path, drive_id, actor, intent, acquired_at, expires_at_ms FROM file_leases WHERE path = ?", params.path)
      .toArray()[0];

    if (existing && existing.actor !== params.actor) {
      return {
        ok: false,
        holder: {
          path: existing.path,
          actor: existing.actor,
          intent: existing.intent,
          acquired_at: existing.acquired_at,
          expires_at: new Date(existing.expires_at_ms).toISOString(),
        },
      };
    }

    const rawTtl = Number(params.ttlSeconds ?? 120);
    const ttl = Number.isFinite(rawTtl) ? Math.min(Math.max(Math.floor(rawTtl), 15), 3600) : 120;
    const acquiredAt = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + ttl * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const intent = (params.intent ?? "").trim().slice(0, 240);

    this.ctx.storage.sql.exec(
      `INSERT INTO file_leases (path, drive_id, actor, intent, acquired_at, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         drive_id = excluded.drive_id,
         actor = excluded.actor,
         intent = excluded.intent,
         acquired_at = excluded.acquired_at,
         expires_at_ms = excluded.expires_at_ms`,
      params.path,
      params.driveId,
      params.actor,
      intent,
      acquiredAt,
      expiresAtMs
    );

    await this.publishEvent({
      type: "lease.acquired",
      drive_id: params.driveId,
      document_id: "",
      path: params.path,
      revision: 0,
      actor: params.actor,
      meta: { intent, expires_at: expiresAt, ttl_seconds: ttl },
    });

    return {
      ok: true,
      lease: {
        path: params.path,
        actor: params.actor,
        intent,
        acquired_at: acquiredAt,
        expires_at: expiresAt,
      },
    };
  }

  async releaseLease(params: {
    driveId: string;
    path: string;
    actor: string;
    force?: boolean;
  }): Promise<{ released: boolean }> {
    const nowMs = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM file_leases WHERE expires_at_ms <= ?", nowMs);

    const existing = this.ctx.storage.sql
      .exec<{ actor: string }>("SELECT actor FROM file_leases WHERE path = ?", params.path)
      .toArray()[0];

    if (!existing) {
      return { released: false };
    }
    if (existing.actor !== params.actor && !params.force) {
      return { released: false };
    }

    this.ctx.storage.sql.exec("DELETE FROM file_leases WHERE path = ?", params.path);

    await this.publishEvent({
      type: "lease.released",
      drive_id: params.driveId,
      document_id: "",
      path: params.path,
      revision: 0,
      actor: params.actor,
      meta: { forced: Boolean(params.force), previous_holder: existing.actor },
    });

    return { released: true };
  }

  async listLeases(): Promise<
    Array<{
      path: string;
      actor: string;
      intent: string;
      acquired_at: string;
      expires_at: string;
    }>
  > {
    const nowMs = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM file_leases WHERE expires_at_ms <= ?", nowMs);

    const rows = this.ctx.storage.sql
      .exec<{
        path: string;
        actor: string;
        intent: string;
        acquired_at: string;
        expires_at_ms: number;
      }>("SELECT path, actor, intent, acquired_at, expires_at_ms FROM file_leases ORDER BY acquired_at DESC")
      .toArray();

    return rows.map((r) => ({
      path: r.path,
      actor: r.actor,
      intent: r.intent,
      acquired_at: r.acquired_at,
      expires_at: new Date(r.expires_at_ms).toISOString(),
    }));
  }

  // -------------------------------------------------------------------------
  // Hot fff Search, Frecency Index, Multi-Grep & 1-Shot Orient
  // -------------------------------------------------------------------------

  async getHotIndexStats(): Promise<{ file_count: number; hot_text_count: number }> {
    const files = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM fff_files")
      .one();
    const texts = this.ctx.storage.sql
      .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM fff_hot_text")
      .one();
    return {
      file_count: Number(files.cnt ?? 0),
      hot_text_count: Number(texts.cnt ?? 0),
    };
  }

  async indexHotFile(params: {
    documentId: string;
    path: string;
    revision: number;
    sizeBytes: number;
    content?: string;
    isDirty?: boolean;
    outlineJson?: string;
  }): Promise<void> {
    const nowMs = Date.now();
    const isDirtyInt = params.isDirty ? 1 : 0;
    const outlineJson = params.outlineJson ?? "[]";

    this.ctx.storage.sql.exec(
      `INSERT INTO fff_files
       (path, document_id, size_bytes, revision, frecency, last_touched_ms, is_dirty, outline_json)
       VALUES (?, ?, ?, ?, 1.5, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         document_id = excluded.document_id,
         size_bytes = excluded.size_bytes,
         revision = excluded.revision,
         frecency = COALESCE(fff_files.frecency, 0) * 0.9 + 1.5,
         last_touched_ms = excluded.last_touched_ms,
         is_dirty = excluded.is_dirty,
         outline_json = CASE WHEN excluded.outline_json != '[]' THEN excluded.outline_json ELSE fff_files.outline_json END`,
      params.path,
      params.documentId,
      params.sizeBytes,
      params.revision,
      nowMs,
      isDirtyInt,
      outlineJson
    );

    if (params.content !== undefined && params.content.length <= HOT_TEXT_MAX_CHARS) {
      this.ctx.storage.sql.exec(
        `INSERT INTO fff_hot_text (path, document_id, revision, content, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           document_id = excluded.document_id,
           revision = excluded.revision,
           content = excluded.content,
           updated_at_ms = excluded.updated_at_ms`,
        params.path,
        params.documentId,
        params.revision,
        params.content,
        nowMs
      );

      if (this.ftsEnabled) {
        try {
          this.ctx.storage.sql.exec("DELETE FROM fff_fts WHERE path = ?", params.path);
          this.ctx.storage.sql.exec(
            "INSERT INTO fff_fts (path, content) VALUES (?, ?)",
            params.path,
            params.content
          );
        } catch {
          // Best-effort FTS update
        }
      }
    }
  }

  async moveFolderIndex(from: string, to: string): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      for (const table of this.ftsEnabled ? ["fff_files", "fff_hot_text", "fff_fts"] : ["fff_files", "fff_hot_text"]) {
        // Drop stale index entries left by previously deleted files at the destination.
        this.ctx.storage.sql.exec(`DELETE FROM ${table} WHERE path >= ? AND path < ?`, to + "/", to + "0");
        this.ctx.storage.sql.exec(
          `UPDATE ${table} SET path=? || substr(path,length(?)+1) WHERE path >= ? AND path < ?`,
          to, from, from + "/", from + "0"
        );
      }
    });
  }

  async removeHotFile(path: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM fff_files WHERE path = ?", path);
    this.ctx.storage.sql.exec("DELETE FROM fff_hot_text WHERE path = ?", path);
    if (this.ftsEnabled) {
      try {
        this.ctx.storage.sql.exec("DELETE FROM fff_fts WHERE path = ?", path);
      } catch {
        // Ignore
      }
    }
  }

  async getHotText(
    path: string
  ): Promise<{ content: string; revision: number; document_id: string } | null> {
    const row = this.ctx.storage.sql
      .exec<{ content: string; revision: number; document_id: string }>(
        "SELECT content, revision, document_id FROM fff_hot_text WHERE path = ?",
        path
      )
      .toArray()[0];
    return row ?? null;
  }

  async fuzzyFindFiles(query: string, limit = 20): Promise<FuzzyFileMatch[]> {
    const safeLimit = Math.min(Math.max(Math.floor(limit || 20), 1), 100);
    const rows = this.ctx.storage.sql
      .exec<FffFileRow>(
        "SELECT path, document_id, size_bytes, revision, frecency, last_touched_ms, is_dirty, outline_json FROM fff_files"
      )
      .toArray();

    const trimmed = query.trim();
    if (!trimmed) {
      return rows
        .sort((a, b) => b.frecency - a.frecency || b.last_touched_ms - a.last_touched_ms)
        .slice(0, safeLimit)
        .map((r) => ({
          path: r.path,
          document_id: r.document_id,
          revision: r.revision,
          size_bytes: r.size_bytes,
          score: Number(r.frecency.toFixed(4)),
          frecency: Number(r.frecency.toFixed(4)),
          is_dirty: r.is_dirty === 1,
        }));
    }

    const scored: FuzzyFileMatch[] = [];
    for (const r of rows) {
      const score = scoreFuzzyFile(trimmed, r.path, r.frecency, r.is_dirty === 1);
      if (score > 0) {
        scored.push({
          path: r.path,
          document_id: r.document_id,
          revision: r.revision,
          size_bytes: r.size_bytes,
          score,
          frecency: Number(r.frecency.toFixed(4)),
          is_dirty: r.is_dirty === 1,
        });
      }
    }

    scored.sort((a, b) => b.score - a.score || b.frecency - a.frecency);
    return scored.slice(0, safeLimit);
  }

  async multiGrep(params: {
    queries: string[];
    pathGlob?: string;
    caseSensitive?: boolean;
    contextLines?: number;
    limit?: number;
    maxTokens?: number;
  }): Promise<{
    queries: string[];
    matches: MultiGrepMatch[];
    files_searched: number;
    truncated: boolean;
  }> {
    const cleanedQueries = Array.from(
      new Set(
        (params.queries || [])
          .map((q) => (typeof q === "string" ? q.trim() : ""))
          .filter((q) => q.length > 0)
      )
    ).slice(0, 20);

    if (cleanedQueries.length === 0) {
      return { queries: [], matches: [], files_searched: 0, truncated: false };
    }

    const caseSensitive = Boolean(params.caseSensitive);
    const contextLines = Math.min(Math.max(Math.floor(params.contextLines ?? 2), 0), 8);
    const limit = Math.min(Math.max(Math.floor(params.limit ?? 50), 1), 200);
    const charBudget =
      params.maxTokens && Number.isFinite(params.maxTokens) && params.maxTokens > 0
        ? Math.floor(params.maxTokens * 4)
        : null;

    let globMatcher: ((p: string) => boolean) | null = null;
    if (params.pathGlob && params.pathGlob.trim()) {
      globMatcher = compileGlob(params.pathGlob.trim());
    }

    const rows = this.ctx.storage.sql
      .exec<{
        path: string;
        document_id: string;
        content: string;
        frecency: number;
        outline_json: string;
      }>(
        `SELECT t.path, t.document_id, t.content,
                COALESCE(f.frecency, 1.0) AS frecency,
                COALESCE(f.outline_json, '[]') AS outline_json
         FROM fff_hot_text t
         LEFT JOIN fff_files f ON f.path = t.path
         ORDER BY COALESCE(f.frecency, 1.0) DESC, t.updated_at_ms DESC`
      )
      .toArray();

    const needles = cleanedQueries.map((q) => ({
      raw: q,
      cmp: caseSensitive ? q : q.toLowerCase(),
    }));

    const matches: MultiGrepMatch[] = [];
    let filesSearched = 0;
    let truncated = false;
    let usedChars = 0;

    for (const row of rows) {
      if (globMatcher && !globMatcher(row.path)) continue;
      filesSearched++;

      const lines = row.content.split(/\r?\n/);
      const symbols = safeParseOutline(row.outline_json);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const haystack = caseSensitive ? line : line.toLowerCase();

        let matchedQuery: string | null = null;
        for (const n of needles) {
          if (haystack.includes(n.cmp)) {
            matchedQuery = n.raw;
            break;
          }
        }
        if (!matchedQuery) continue;

        const before: Array<{ line_number: number; text: string }> = [];
        for (let b = Math.max(0, i - contextLines); b < i; b++) {
          before.push({ line_number: b + 1, text: lines[b] });
        }
        const after: Array<{ line_number: number; text: string }> = [];
        for (let a = i + 1; a <= Math.min(lines.length - 1, i + contextLines); a++) {
          after.push({ line_number: a + 1, text: lines[a] });
        }

        const item: MultiGrepMatch = {
          document_id: row.document_id,
          path: row.path,
          line_number: i + 1,
          line,
          matched_query: matchedQuery,
          enclosing_symbol: findEnclosingSymbol(symbols, i + 1),
          context_before: before,
          context_after: after,
          frecency: Number(row.frecency.toFixed(4)),
        };

        const itemSize =
          row.path.length +
          line.length +
          before.reduce((acc, x) => acc + x.text.length, 0) +
          after.reduce((acc, x) => acc + x.text.length, 0) +
          80;

        if (charBudget !== null && matches.length > 0 && usedChars + itemSize > charBudget) {
          truncated = true;
          return { queries: cleanedQueries, matches, files_searched: filesSearched, truncated };
        }

        matches.push(item);
        usedChars += itemSize;

        if (matches.length >= limit) {
          truncated = true;
          return { queries: cleanedQueries, matches, files_searched: filesSearched, truncated };
        }
      }
    }

    return {
      queries: cleanedQueries,
      matches,
      files_searched: filesSearched,
      truncated,
    };
  }

  async orient(params: {
    query?: string;
    symbols?: string[];
    limit?: number;
  }): Promise<{
    hot_files: Array<{
      path: string;
      document_id: string;
      revision: number;
      size_bytes: number;
      frecency: number;
      is_dirty: boolean;
      symbol_count: number;
    }>;
    fuzzy_matches: FuzzyFileMatch[];
    symbol_hits: Array<{
      path: string;
      document_id: string;
      name: string;
      kind: string;
      line: number;
      depth: number;
      frecency: number;
    }>;
    active_leases: Array<{
      path: string;
      actor: string;
      intent: string;
      acquired_at: string;
      expires_at: string;
    }>;
    live_presence: PresenceEntryDTO[];
    blackboard: BlackboardEntryDTO[];
    recent_events: DriveEvent[];
  }> {
    const safeLimit = Math.min(Math.max(Math.floor(params.limit ?? 15), 1), 100);
    const allFiles = this.ctx.storage.sql
      .exec<FffFileRow>(
        "SELECT path, document_id, size_bytes, revision, frecency, last_touched_ms, is_dirty, outline_json FROM fff_files ORDER BY frecency DESC, last_touched_ms DESC"
      )
      .toArray();

    const hotFiles = allFiles.slice(0, safeLimit).map((r) => ({
      path: r.path,
      document_id: r.document_id,
      revision: r.revision,
      size_bytes: r.size_bytes,
      frecency: Number(r.frecency.toFixed(4)),
      is_dirty: r.is_dirty === 1,
      symbol_count: safeParseOutline(r.outline_json).length,
    }));

    const query = (params.query || "").trim();
    const fuzzyMatches = query ? await this.fuzzyFindFiles(query, safeLimit) : [];

    const symbolQueries = Array.from(
      new Set(
        (params.symbols && params.symbols.length > 0 ? params.symbols : query ? [query] : [])
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      )
    );

    const symbolHits: Array<{
      path: string;
      document_id: string;
      name: string;
      kind: string;
      line: number;
      depth: number;
      frecency: number;
    }> = [];

    if (symbolQueries.length > 0) {
      for (const file of allFiles) {
        const syms = safeParseOutline(file.outline_json);
        for (const sym of syms) {
          const symLower = sym.name.toLowerCase();
          if (symbolQueries.some((sq) => symLower.includes(sq))) {
            symbolHits.push({
              path: file.path,
              document_id: file.document_id,
              name: sym.name,
              kind: sym.kind,
              line: sym.line,
              depth: sym.depth,
              frecency: Number(file.frecency.toFixed(4)),
            });
            if (symbolHits.length >= safeLimit * 2) break;
          }
        }
        if (symbolHits.length >= safeLimit * 2) break;
      }
    }

    const recentRows = this.ctx.storage.sql
      .exec<EventRow>(
        `SELECT seq, type, drive_id, document_id, path, revision, actor, timestamp, meta_json
         FROM events
         ORDER BY seq DESC
         LIMIT 20`
      )
      .toArray();

    const recentEvents: DriveEvent[] = recentRows.map((r) => ({
      seq: r.seq,
      type: r.type,
      drive_id: r.drive_id,
      document_id: r.document_id,
      path: r.path,
      revision: r.revision,
      actor: r.actor,
      timestamp: r.timestamp,
      meta: r.meta_json
        ? (JSON.parse(r.meta_json) as Record<string, string | number | boolean | null>)
        : undefined,
    }));

    const [activeLeases, livePresence, blackboard] = await Promise.all([
      this.listLeases(),
      this.listPresence(),
      this.listBlackboard(),
    ]);

    return {
      hot_files: hotFiles,
      fuzzy_matches: fuzzyMatches,
      symbol_hits: symbolHits,
      active_leases: activeLeases,
      live_presence: livePresence,
      blackboard,
      recent_events: recentEvents,
    };
  }

  // -------------------------------------------------------------------------
  // Live Multiplayer Presence
  // -------------------------------------------------------------------------

  async listPresence(): Promise<PresenceEntryDTO[]> {
    const cutoff = Date.now() - PRESENCE_TTL_MS;
    this.ctx.storage.sql.exec("DELETE FROM live_presence WHERE updated_at_ms <= ?", cutoff);

    const rows = this.ctx.storage.sql
      .exec<{
        actor: string;
        path: string;
        line: number;
        status: string;
        intent: string;
        updated_at_ms: number;
      }>("SELECT actor, path, line, status, intent, updated_at_ms FROM live_presence ORDER BY updated_at_ms DESC")
      .toArray();

    return rows.map((r) => ({
      actor: r.actor,
      path: r.path,
      line: r.line,
      status: r.status,
      intent: r.intent,
      updated_at: new Date(r.updated_at_ms).toISOString(),
    }));
  }

  async updatePresence(params: {
    actor: string;
    path?: string;
    line?: number;
    status?: string;
    intent?: string;
  }): Promise<PresenceEntryDTO[]> {
    const nowMs = Date.now();
    const actor = (params.actor || "anonymous").trim().slice(0, 120);
    const path = (params.path ?? "").trim().slice(0, 500);
    const line =
      params.line !== undefined && Number.isFinite(params.line) && params.line >= 1
        ? Math.floor(params.line)
        : 1;
    const status = (params.status || "active").trim().slice(0, 40);
    const intent = (params.intent ?? "").trim().slice(0, 240);

    this.ctx.storage.sql.exec(
      `INSERT INTO live_presence (actor, path, line, status, intent, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(actor) DO UPDATE SET
         path = excluded.path,
         line = excluded.line,
         status = excluded.status,
         intent = excluded.intent,
         updated_at_ms = excluded.updated_at_ms`,
      actor,
      path,
      line,
      status,
      intent,
      nowMs
    );

    const presence = await this.listPresence();
    await this.broadcastJson({ type: "presence.update", presence });
    return presence;
  }

  // -------------------------------------------------------------------------
  // Inline @agent Comment Threads
  // -------------------------------------------------------------------------

  async commentPath(threadId: string): Promise<string | null> {
    return this.ctx.storage.sql.exec<{ path: string }>(
      "SELECT path FROM comment_threads WHERE id=?", threadId
    ).toArray()[0]?.path ?? null;
  }

  async listComments(path?: string): Promise<CommentThreadDTO[]> {
    const rows = path
      ? this.ctx.storage.sql
          .exec<CommentRow>(
            "SELECT * FROM comment_threads WHERE path = ? ORDER BY updated_at DESC",
            path
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<CommentRow>("SELECT * FROM comment_threads ORDER BY updated_at DESC LIMIT 200")
          .toArray();

    return rows.map((r) => this.mapCommentRow(r));
  }

  async createCommentThread(params: {
    driveId: string;
    path: string;
    startLine: number;
    endLine: number;
    actor: string;
    body: string;
    mentions?: string[];
    suggestedDiff?: string | null;
  }): Promise<CommentThreadDTO> {
    const now = new Date().toISOString();
    const threadId = `cmt_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const startLine = Math.max(1, Math.floor(params.startLine || 1));
    const endLine = Math.max(startLine, Math.floor(params.endLine || startLine));
    const suggestedDiff = params.suggestedDiff ?? null;

    const firstMsg: CommentMessage = {
      id: `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      actor: params.actor,
      body: params.body,
      mentions: extractMentionsFromBody(params.body, params.mentions),
      suggested_diff: suggestedDiff,
      created_at: now,
    };

    const messagesJson = JSON.stringify([firstMsg]);
    this.ctx.storage.sql.exec(
      `INSERT INTO comment_threads
       (id, drive_id, path, start_line, end_line, status, messages_json, suggested_diff, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`,
      threadId,
      params.driveId,
      params.path,
      startLine,
      endLine,
      messagesJson,
      suggestedDiff,
      params.actor,
      now,
      now
    );

    const thread: CommentThreadDTO = {
      id: threadId,
      drive_id: params.driveId,
      path: params.path,
      start_line: startLine,
      end_line: endLine,
      status: "open",
      messages: [firstMsg],
      suggested_diff: suggestedDiff,
      created_by: params.actor,
      created_at: now,
      updated_at: now,
    };

    await this.broadcastJson({ type: "comment.updated", action: "created", thread });
    return thread;
  }

  async replyCommentThread(params: {
    threadId: string;
    actor: string;
    body: string;
    suggestedDiff?: string | null;
    status?: "open" | "resolved";
  }): Promise<CommentThreadDTO | null> {
    const existing = this.ctx.storage.sql
      .exec<CommentRow>("SELECT * FROM comment_threads WHERE id = ?", params.threadId)
      .toArray()[0];

    if (!existing) return null;

    const current = this.mapCommentRow(existing);
    const now = new Date().toISOString();
    const reply: CommentMessage = {
      id: `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      actor: params.actor,
      body: params.body,
      mentions: extractMentionsFromBody(params.body),
      suggested_diff: params.suggestedDiff ?? null,
      created_at: now,
    };

    const nextMessages = [...current.messages, reply];
    const nextStatus = params.status ?? current.status;
    const nextDiff =
      params.suggestedDiff !== undefined ? params.suggestedDiff : current.suggested_diff;

    this.ctx.storage.sql.exec(
      `UPDATE comment_threads
       SET messages_json = ?, suggested_diff = ?, status = ?, updated_at = ?
       WHERE id = ?`,
      JSON.stringify(nextMessages),
      nextDiff,
      nextStatus,
      now,
      params.threadId
    );

    const updated: CommentThreadDTO = {
      ...current,
      messages: nextMessages,
      suggested_diff: nextDiff,
      status: nextStatus,
      updated_at: now,
    };

    await this.broadcastJson({ type: "comment.updated", action: "replied", thread: updated });
    return updated;
  }

  async resolveCommentThread(
    threadId: string,
    status: "open" | "resolved"
  ): Promise<CommentThreadDTO | null> {
    const existing = this.ctx.storage.sql
      .exec<CommentRow>("SELECT * FROM comment_threads WHERE id = ?", threadId)
      .toArray()[0];
    if (!existing) return null;

    const now = new Date().toISOString();
    const safeStatus = status === "resolved" ? "resolved" : "open";
    this.ctx.storage.sql.exec(
      "UPDATE comment_threads SET status = ?, updated_at = ? WHERE id = ?",
      safeStatus,
      now,
      threadId
    );

    const updated: CommentThreadDTO = {
      ...this.mapCommentRow(existing),
      status: safeStatus,
      updated_at: now,
    };

    await this.broadcastJson({ type: "comment.updated", action: "status", thread: updated });
    return updated;
  }

  // -------------------------------------------------------------------------
  // Shared Swarm Blackboard (Working Memory)
  // -------------------------------------------------------------------------

  async listBlackboard(): Promise<BlackboardEntryDTO[]> {
    const rows = this.ctx.storage.sql
      .exec<{
        key: string;
        category: string;
        value_json: string;
        updated_by: string;
        updated_at: string;
      }>("SELECT key, category, value_json, updated_by, updated_at FROM swarm_blackboard ORDER BY updated_at DESC")
      .toArray();

    return rows.map((r) => {
      let value: BlackboardValue = r.value_json;
      try {
        value = JSON.parse(r.value_json) as BlackboardValue;
      } catch {
        value = r.value_json;
      }
      return {
        key: r.key,
        category: r.category,
        value,
        updated_by: r.updated_by,
        updated_at: r.updated_at,
      };
    });
  }

  async setBlackboardEntry(params: {
    key: string;
    category?: string;
    value: BlackboardValue;
    actor: string;
  }): Promise<BlackboardEntryDTO> {
    const key = params.key.trim().slice(0, 128);
    const category = (params.category || "note").trim().slice(0, 64);
    const now = new Date().toISOString();
    const valueJson = JSON.stringify(params.value ?? null);

    this.ctx.storage.sql.exec(
      `INSERT INTO swarm_blackboard (key, category, value_json, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         category = excluded.category,
         value_json = excluded.value_json,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
      key,
      category,
      valueJson,
      params.actor,
      now
    );

    const entry: BlackboardEntryDTO = {
      key,
      category,
      value: params.value ?? null,
      updated_by: params.actor,
      updated_at: now,
    };

    await this.broadcastJson({ type: "blackboard.updated", action: "set", entry });
    return entry;
  }

  async deleteBlackboardEntry(key: string): Promise<{ deleted: boolean }> {
    const existing = this.ctx.storage.sql
      .exec<{ key: string }>("SELECT key FROM swarm_blackboard WHERE key = ?", key)
      .toArray()[0];
    if (!existing) return { deleted: false };

    this.ctx.storage.sql.exec("DELETE FROM swarm_blackboard WHERE key = ?", key);
    await this.broadcastJson({ type: "blackboard.updated", action: "deleted", key });
    return { deleted: true };
  }

  // -------------------------------------------------------------------------
  // Event Journal & Trash Purge Alarm
  // -------------------------------------------------------------------------

  async publishEvent(
    event: Omit<DriveEvent, "seq" | "timestamp">
  ): Promise<DriveEvent> {
    const timestamp = new Date().toISOString();
    const metaJson = JSON.stringify(event.meta ?? {});
    const row = this.ctx.storage.sql
      .exec<{ seq: number }>(
        `INSERT INTO events (type, drive_id, document_id, path, revision, actor, timestamp, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING seq`,
        event.type,
        event.drive_id,
        event.document_id,
        event.path,
        event.revision,
        event.actor,
        timestamp,
        metaJson
      )
      .one();

    const fullEvent: DriveEvent = {
      seq: row.seq,
      type: event.type,
      drive_id: event.drive_id,
      document_id: event.document_id,
      path: event.path,
      revision: event.revision,
      actor: event.actor,
      timestamp,
      meta: event.meta,
    };

    if (row.seq % 200 === 0) {
      this.ctx.storage.sql.exec(
        "DELETE FROM events WHERE seq < ?",
        row.seq - 5000
      );
    }

    await this.broadcastJson(fullEvent);
    return fullEvent;
  }

  async listEvents(sinceSeq = 0, limit = 100): Promise<DriveEvent[]> {
    const safeLimit = Math.min(Math.max(limit, 1), 500);
    const rows = this.ctx.storage.sql
      .exec<EventRow>(
        `SELECT seq, type, drive_id, document_id, path, revision, actor, timestamp, meta_json
         FROM events
         WHERE seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
        sinceSeq,
        safeLimit
      )
      .toArray();

    return rows.map((r) => ({
      seq: r.seq,
      type: r.type,
      drive_id: r.drive_id,
      document_id: r.document_id,
      path: r.path,
      revision: r.revision,
      actor: r.actor,
      timestamp: r.timestamp,
      meta: r.meta_json
        ? (JSON.parse(r.meta_json) as Record<string, string | number | boolean | null>)
        : undefined,
    }));
  }

  async schedulePurge(params: {
    documentId: string;
    driveId: string;
    path: string;
    purgeAtMs: number;
  }): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO pending_purges (document_id, drive_id, path, purge_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(document_id) DO UPDATE SET purge_at_ms = excluded.purge_at_ms`,
      params.documentId,
      params.driveId,
      params.path,
      params.purgeAtMs
    );
    await this.rescheduleNextAlarm();
  }

  async cancelPurge(documentId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "DELETE FROM pending_purges WHERE document_id = ?",
      documentId
    );
    await this.rescheduleNextAlarm();
  }

  private async rescheduleNextAlarm(): Promise<void> {
    const next = this.ctx.storage.sql
      .exec<{ min_ms: number | null }>(
        "SELECT MIN(purge_at_ms) AS min_ms FROM pending_purges"
      )
      .one();
    if (next.min_ms !== null) {
      await this.ctx.storage.setAlarm(next.min_ms);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  async alarm(): Promise<void> {
    const nowMs = Date.now();
    const expired = this.ctx.storage.sql
      .exec<{ document_id: string; drive_id: string; path: string }>(
        "SELECT document_id, drive_id, path FROM pending_purges WHERE purge_at_ms <= ?",
        nowMs
      )
      .toArray();

    for (const item of expired) {
      const revRows = await this.env.DB.prepare(
        "SELECT r2_key FROM file_revisions WHERE document_id = ?"
      )
        .bind(item.document_id)
        .all<{ r2_key: string }>();

      const fileRow = await this.env.DB.prepare(
        "SELECT r2_key, revision, deleted_at FROM files WHERE document_id = ?"
      )
        .bind(item.document_id)
        .first<{ r2_key: string; revision: number; deleted_at: string | null }>();

      if (fileRow && fileRow.deleted_at) {
        const keys = new Set<string>([fileRow.r2_key]);
        for (const r of revRows.results) keys.add(r.r2_key);
        for (const key of keys) {
          const pinned = await this.env.DB.prepare(
            "SELECT 1 AS pinned FROM drive_snapshot_items WHERE r2_key = ? LIMIT 1"
          )
            .bind(key)
            .first<{ pinned: number }>();
          if (!pinned) {
            await this.env.BLOBS.delete(key);
          }
        }
        await this.env.DB.prepare("DELETE FROM files WHERE document_id = ?")
          .bind(item.document_id)
          .run();

        await this.removeHotFile(item.path);

        await this.publishEvent({
          type: "file.purged",
          drive_id: item.drive_id,
          document_id: item.document_id,
          path: item.path,
          revision: fileRow.revision,
          actor: "system:trash-gc",
        });
      }

      this.ctx.storage.sql.exec(
        "DELETE FROM pending_purges WHERE document_id = ?",
        item.document_id
      );
    }

    await this.rescheduleNextAlarm();
  }

  // -------------------------------------------------------------------------
  // WebSocket Hibernation (Live Events, Presence & Co-Editing Sync)
  // -------------------------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(JSON.parse(request.headers.get("X-OpenDrive-Identity")!));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const [identity] = await this.activeSockets([ws]);
    if (!identity) return;
    if (typeof message !== "string") return;
    if (message === "ping") {
      ws.send("pong");
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      const raw: unknown = JSON.parse(message);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      parsed = raw as Record<string, unknown>;
    } catch {
      return;
    }

    if (parsed.type === "presence") {
      await this.updatePresence({
        actor: identity.actor,
        path: typeof parsed.path === "string" ? parsed.path : "",
        line: typeof parsed.line === "number" ? parsed.line : 1,
        status: typeof parsed.status === "string" ? parsed.status : "active",
        intent: typeof parsed.intent === "string" ? parsed.intent : "",
      });
      return;
    }

    if (parsed.type === "doc.sync" && identity.writable) {
      await this.broadcastJson(
        {
          type: "doc.sync",
          path: typeof parsed.path === "string" ? parsed.path : "",
          actor: identity.actor,
          content: typeof parsed.content === "string" ? parsed.content : undefined,
          cursor: parsed.cursor ?? null,
          revision: typeof parsed.revision === "number" ? parsed.revision : undefined,
          timestamp: new Date().toISOString(),
        },
        ws
      );
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed
    }
  }
}
