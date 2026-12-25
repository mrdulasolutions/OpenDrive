import { sha256Hex } from "./auth";
import { parentPaths, splitPath, type FileRecord } from "./types";

interface Write {
  driveId: string;
  path: string;
  existing?: FileRecord | null;
  format: string;
  isBinary: boolean;
  actor: string;
  summary: string;
  externalId?: string | null;
  mergedFrom?: number | null;
  shareId?: string;
  approval?: {id: string; reviewer: string};
}

// The coordinator reserves a number, not a lock. Only a successful D1
// transaction advances the file. Gaps are OK after an interrupted write.
export async function saveRevision(
  env: Env,
  write: Write,
  data: Uint8Array | { r2Key: string; size: number; hash: string; documentId: string }
): Promise<FileRecord | null> {
  const { driveId, path, existing, format, isBinary, actor, summary } = write;
  const docId = existing?.document_id ?? (data instanceof Uint8Array
    ? "doc_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16)
    : data.documentId);
  // A snapshot may point to an older revision. This also covers drives
  // restored before the coordinator stopped rewinding its counter.
  const history = existing && await env.DB.prepare(
    "SELECT MAX(revision) AS latest FROM file_revisions WHERE document_id = ? AND drive_id = ?"
  ).bind(docId, driveId).first<{latest: number | null}>();
  const { nextRevision: rev } = await env.DRIVE_COORDINATOR.getByName(driveId).claimRevision({
    documentId: docId, knownRevision: Math.max(history?.latest ?? 0, existing?.revision ?? 0),
  });
  const size = data instanceof Uint8Array ? data.byteLength : data.size;
  const hash = data instanceof Uint8Array ? await sha256Hex(data) : data.hash;
  const r2Key = data instanceof Uint8Array
    ? `drives/${driveId}/docs/${docId}/r${rev}-${crypto.randomUUID()}` : data.r2Key;
  if (data instanceof Uint8Array) {
    await env.BLOBS.put(r2Key, data, {
      httpMetadata: { contentType: format },
      customMetadata: { document_id: docId, revision: String(rev), sha256: hash },
    });
  }

  const { folderId, filename } = splitPath(path);
  const now = new Date().toISOString();
  // If another reviewer already decided, leave the file untouched.
  const pending = write.approval
    ? " AND EXISTS (SELECT 1 FROM pending_approvals WHERE id=? AND drive_id=? AND status='pending')"
    : "";
  const guard = write.approval ? [write.approval.id, driveId] : [];
  const parents = JSON.stringify(parentPaths(path));
  const pointer = existing
    ? env.DB.prepare(
        `UPDATE files SET format=?, is_binary=?, size_bytes=?, revision=?, sha256=?, r2_key=?, updated_at=?
         WHERE document_id=? AND drive_id=? AND path=? AND revision=? AND r2_key=? AND deleted_at IS NULL${pending}
         RETURNING *`
      ).bind(format, Number(isBinary), size, rev, hash, r2Key, now, docId, driveId, path, existing.revision, existing.r2_key, ...guard)
    : env.DB.prepare(
        `INSERT INTO files
         (document_id, drive_id, path, filename, folder_id, format, is_binary, size_bytes, revision,
          sha256, r2_key, external_id, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE 1${pending}
         AND NOT EXISTS (SELECT 1 FROM drive_folders WHERE drive_id=? AND path=?)
         AND NOT EXISTS (SELECT 1 FROM files WHERE drive_id=? AND deleted_at IS NULL AND
           (path IN (SELECT value FROM json_each(?)) OR (path >= ? AND path < ?)))
         ON CONFLICT DO NOTHING RETURNING *`
      ).bind(docId, driveId, path, filename, folderId, format, Number(isBinary), size, rev,
        hash, r2Key, write.externalId ?? null, now, now, ...guard, driveId, path, driveId, parents, path + "/", path + "0");
  const statements = [
    pointer,
    env.DB.prepare(
      `INSERT INTO file_revisions
       (id, document_id, drive_id, revision, size_bytes, sha256, r2_key, actor, summary, merged_from_revision, created_at)
       SELECT ?, document_id, drive_id, revision, size_bytes, sha256, r2_key, ?, ?, ?, ?
       FROM files WHERE document_id=? AND drive_id=? AND revision=? AND r2_key=?`
    ).bind(crypto.randomUUID(), actor, summary, write.mergedFrom ?? null, now, docId, driveId, rev, r2Key),
  ];
  // Persist parents on commit so deleting the last file keeps the folder.
  if (!existing && parents !== "[]") {
    statements.push(env.DB.prepare(
      `INSERT OR IGNORE INTO drive_folders (drive_id, path, created_at)
       SELECT ?, value, ? FROM json_each(?) WHERE EXISTS
       (SELECT 1 FROM files WHERE document_id=? AND r2_key=?)`
    ).bind(driveId, now, parents, docId, r2Key));
  }
  if (write.approval) {
    statements.push(env.DB.prepare(
      `UPDATE pending_approvals SET status='approved', reviewed_by=?, reviewed_at=?
       WHERE id=? AND drive_id=? AND status='pending'
       AND EXISTS (SELECT 1 FROM files WHERE document_id=? AND r2_key=?)`
    ).bind(write.approval.reviewer, now, write.approval.id, driveId, docId, r2Key));
  }
  if (write.shareId) {
    statements.push(env.DB.prepare(
      `UPDATE share_links SET use_count=use_count+1 WHERE id=? AND drive_id=?
       AND EXISTS (SELECT 1 FROM files WHERE document_id=? AND r2_key=?)`
    ).bind(write.shareId, driveId, docId, r2Key));
  }
  const [saved] = await env.DB.batch<FileRecord>(statements);
  if (saved.results.length) return saved.results[0];

  // Only discard this attempt's unique object after a definite lost race.
  // A network error may mean the commit succeeded. Never delete on ambiguity.
  await env.BLOBS.delete(r2Key).catch(() => {});
  return null;
}
