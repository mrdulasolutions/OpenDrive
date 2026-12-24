/**
 * Hybrid Semantic + BM25 Search Engine.
 *
 * - Automatically splits text/code/markdown (and extracted Markdown views) into line-aware chunks
 *   stored in D1 `search_chunks`.
 * - When optional Cloudflare Workers AI (`env.AI`) + Vectorize (`env.VECTORIZE`) bindings are
 *   configured, embeds each chunk with `@cf/baai/bge-base-en-v1.5` and merges Vectorize cosine
 *   similarity with D1 BM25 scores using Reciprocal Rank Fusion (RRF).
 * - Works out-of-the-box locally and on Free Cloudflare accounts using D1 BM25 + path/stem boosting.
 */

interface OptionalAiEmbedder {
  run?: (model: string, input: { text: string[] }) => Promise<{ data?: number[][] }>;
}

interface OptionalVectorizeIndex {
  upsert?: (vectors: Array<{ id: string; values: number[]; metadata?: Record<string, string | number> }>) => Promise<unknown>;
  deleteByIds?: (ids: string[]) => Promise<unknown>;
  query?: (
    vector: number[],
    opts?: { topK?: number; filter?: Record<string, string>; returnMetadata?: boolean }
  ) => Promise<{ matches?: Array<{ id: string; score: number; metadata?: Record<string, unknown> }> }>;
}

export interface SemanticSearchHit {
  document_id: string;
  path: string;
  chunk_index: number;
  start_line: number;
  end_line: number;
  score: number;
  snippet: string;
  mode: "hybrid-vectorize" | "hybrid-bm25";
}

const STOPWORDS = new Set([
  "the", "and", "for", "that", "with", "this", "from", "are", "was", "were", "have", "has",
  "had", "not", "but", "what", "where", "when", "how", "who", "our", "your", "their", "about",
  "into", "can", "will", "just", "should", "could", "would", "all", "any", "find", "show",
]);

function stemToken(w: string): string {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("es")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

export function tokenizeText(text: string): string[] {
  const raw = text
    .toLowerCase()
    .replace(/[^a-z0-9_/-]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
  const out: string[] = [];
  for (const w of raw) {
    out.push(w);
    const s = stemToken(w);
    if (s !== w && s.length >= 2) out.push(s);
  }
  return out;
}

export function chunkTextByLines(
  text: string,
  maxChars = 700,
  overlapLines = 3
): Array<{ chunkIndex: number; startLine: number; endLine: number; content: string }> {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const chunks: Array<{ chunkIndex: number; startLine: number; endLine: number; content: string }> = [];
  let i = 0;
  let chunkIndex = 0;

  while (i < lines.length && chunkIndex < 60) {
    const startIdx = i;
    let charCount = 0;
    const buf: string[] = [];
    while (i < lines.length && (buf.length === 0 || charCount + lines[i].length <= maxChars)) {
      buf.push(lines[i]);
      charCount += lines[i].length + 1;
      i++;
    }
    const content = buf.join("\n").trim();
    if (content.length > 0) {
      chunks.push({
        chunkIndex: chunkIndex++,
        startLine: startIdx + 1,
        endLine: i,
        content,
      });
    }
    if (i < lines.length && overlapLines > 0) {
      i = Math.max(startIdx + 1, i - overlapLines);
    }
  }
  return chunks;
}

export async function indexDocumentForSearch(params: {
  env: Env;
  driveId: string;
  documentId: string;
  path: string;
  text: string;
}): Promise<number> {
  const { env, driveId, documentId, path, text } = params;
  const trimmed = text.trim();
  const now = new Date().toISOString();

  // Fetch existing chunk IDs for optional Vectorize cleanup
  const oldChunks = await env.DB.prepare("SELECT id FROM search_chunks WHERE document_id = ?")
    .bind(documentId)
    .all<{ id: string }>();

  await env.DB.prepare("DELETE FROM search_chunks WHERE document_id = ?").bind(documentId).run();

  const maybeVec = (env as unknown as { VECTORIZE?: OptionalVectorizeIndex }).VECTORIZE;
  if (maybeVec?.deleteByIds && oldChunks.results.length > 0) {
    try {
      await maybeVec.deleteByIds(oldChunks.results.map((r) => r.id));
    } catch {
      // Non-fatal
    }
  }

  if (!trimmed) return 0;

  const chunks = chunkTextByLines(trimmed.slice(0, 120_000));
  if (chunks.length === 0) return 0;

  const pathTokens = tokenizeText(path).join(" ");
  const stmts = chunks.map((ch) => {
    const chunkId = `${documentId}#${ch.chunkIndex}`;
    const tokens = `${pathTokens} ${tokenizeText(ch.content).join(" ")}`.slice(0, 4000);
    return env.DB.prepare(
      `INSERT INTO search_chunks (id, drive_id, document_id, path, chunk_index, start_line, end_line, content, tokens, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      chunkId,
      driveId,
      documentId,
      path,
      ch.chunkIndex,
      ch.startLine,
      ch.endLine,
      ch.content,
      tokens,
      now
    );
  });

  // Batch in groups of 25 for D1 limits
  for (let i = 0; i < stmts.length; i += 25) {
    await env.DB.batch(stmts.slice(i, i + 25));
  }

  // Optional Workers AI + Vectorize embedding upsert
  const maybeAi = (env as unknown as { AI?: OptionalAiEmbedder }).AI;
  if (maybeAi?.run && maybeVec?.upsert) {
    try {
      const inputs = chunks.map((ch) => `${path}\n${ch.content}`);
      const emb = await maybeAi.run("@cf/baai/bge-base-en-v1.5", { text: inputs });
      if (emb?.data && emb.data.length === chunks.length) {
        const vectors = chunks.map((ch, idx) => ({
          id: `${documentId}#${ch.chunkIndex}`,
          values: emb.data![idx],
          metadata: {
            drive_id: driveId,
            document_id: documentId,
            path,
            chunk_index: ch.chunkIndex,
          },
        }));
        await maybeVec.upsert(vectors);
      }
    } catch {
      // Fall back cleanly to D1 BM25 chunks
    }
  }

  return chunks.length;
}

export async function removeDocumentFromSearch(env: Env, documentId: string): Promise<void> {
  const oldChunks = await env.DB.prepare("SELECT id FROM search_chunks WHERE document_id = ?")
    .bind(documentId)
    .all<{ id: string }>();
  await env.DB.prepare("DELETE FROM search_chunks WHERE document_id = ?").bind(documentId).run();
  const maybeVec = (env as unknown as { VECTORIZE?: OptionalVectorizeIndex }).VECTORIZE;
  if (maybeVec?.deleteByIds && oldChunks.results.length > 0) {
    try {
      await maybeVec.deleteByIds(oldChunks.results.map((r) => r.id));
    } catch {
      // Non-fatal
    }
  }
}

export async function runHybridSemanticSearch(params: {
  env: Env;
  driveId: string;
  query: string;
  folderPrefix?: string;
  limit?: number;
}): Promise<{ mode: "hybrid-vectorize" | "hybrid-bm25"; results: SemanticSearchHit[] }> {
  const { env, driveId, query, folderPrefix } = params;
  const limit = Math.min(Math.max(params.limit ?? 12, 1), 50);
  const queryTerms = Array.from(new Set(tokenizeText(query)));
  const lowerQuery = query.trim().toLowerCase();

  // Load candidate chunks for this drive (excluding deleted files)
  const where = ["sc.drive_id = ?", "f.deleted_at IS NULL"];
  const binds: unknown[] = [driveId];
  if (folderPrefix) {
    const escaped = folderPrefix.replace(/[\\%_]/g, (c) => `\\${c}`);
    where.push("(sc.path = ? OR sc.path LIKE ? ESCAPE '\\')");
    binds.push(folderPrefix, `${escaped}/%`);
  }

  const rows = await env.DB.prepare(
    `SELECT sc.id, sc.document_id, sc.path, sc.chunk_index, sc.start_line, sc.end_line, sc.content, sc.tokens
     FROM search_chunks sc
     JOIN files f ON f.document_id = sc.document_id
     WHERE ${where.join(" AND ")}
     LIMIT 1500`
  )
    .bind(...binds)
    .all<{
      id: string;
      document_id: string;
      path: string;
      chunk_index: number;
      start_line: number;
      end_line: number;
      content: string;
      tokens: string;
    }>();

  // BM25-inspired scoring across chunks
  const docs = rows.results;
  const N = Math.max(docs.length, 1);
  const df = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const d of docs) {
      if (d.tokens.includes(term)) count++;
    }
    df.set(term, count);
  }

  const bm25Scores = new Map<string, number>();
  const chunkMap = new Map(docs.map((d) => [d.id, d]));

  for (const d of docs) {
    const tokenList = d.tokens.split(" ");
    const docLen = Math.max(tokenList.length, 1);
    const freq = new Map<string, number>();
    for (const t of tokenList) freq.set(t, (freq.get(t) || 0) + 1);

    let score = 0;
    for (const term of queryTerms) {
      const tf = freq.get(term) || 0;
      if (tf === 0) continue;
      const docFreq = df.get(term) || 1;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const k1 = 1.5;
      const b = 0.75;
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (docLen / 80))));
    }

    // Exact phrase & path boost
    if (lowerQuery.length >= 3 && d.content.toLowerCase().includes(lowerQuery)) {
      score += 3.5;
    }
    if (lowerQuery.length >= 3 && d.path.toLowerCase().includes(lowerQuery)) {
      score += 2.5;
    }

    if (score > 0) bm25Scores.set(d.id, score);
  }

  // Optional Vectorize dense retrieval + Reciprocal Rank Fusion
  const maybeAi = (env as unknown as { AI?: OptionalAiEmbedder }).AI;
  const maybeVec = (env as unknown as { VECTORIZE?: OptionalVectorizeIndex }).VECTORIZE;
  const vecRanks = new Map<string, number>();
  let usedVectorize = false;

  if (maybeAi?.run && maybeVec?.query) {
    try {
      const emb = await maybeAi.run("@cf/baai/bge-base-en-v1.5", { text: [query] });
      const vec = emb?.data?.[0];
      if (vec) {
        const vRes = await maybeVec.query(vec, {
          topK: limit * 2,
          filter: { drive_id: driveId },
          returnMetadata: true,
        });
        const matches = vRes?.matches || [];
        if (matches.length > 0) {
          usedVectorize = true;
          matches.forEach((m, idx) => vecRanks.set(m.id, idx + 1));
        }
      }
    } catch {
      // Fall back to BM25 only
    }
  }

  const bm25Sorted = Array.from(bm25Scores.entries()).sort((a, b) => b[1] - a[1]);
  const bm25Ranks = new Map<string, number>();
  bm25Sorted.forEach(([id], idx) => bm25Ranks.set(id, idx + 1));

  const candidateIds = new Set<string>([...bm25Ranks.keys(), ...vecRanks.keys()]);
  const fused: Array<{ id: string; score: number }> = [];

  for (const id of candidateIds) {
    if (!chunkMap.has(id)) continue;
    let score = 0;
    if (usedVectorize) {
      const vr = vecRanks.get(id);
      const br = bm25Ranks.get(id);
      if (vr !== undefined) score += 1 / (60 + vr);
      if (br !== undefined) score += 1 / (60 + br);
    } else {
      score = bm25Scores.get(id) || 0;
    }
    fused.push({ id, score });
  }

  fused.sort((a, b) => b.score - a.score);
  const mode = usedVectorize ? "hybrid-vectorize" : "hybrid-bm25";

  const results: SemanticSearchHit[] = fused.slice(0, limit).map(({ id, score }) => {
    const ch = chunkMap.get(id)!;
    return {
      document_id: ch.document_id,
      path: ch.path,
      chunk_index: ch.chunk_index,
      start_line: ch.start_line,
      end_line: ch.end_line,
      score: Number(score.toFixed(4)),
      snippet: ch.content.slice(0, 320),
      mode,
    };
  });

  return { mode, results };
}
