import { Hono } from "hono";
import { checkSandboxWriteAllowed } from "../auth";
import { canWritePaths } from "../governance";
import { parentPaths } from "../types";
import { resolveDrive, recordAudit, type AppBindings, type AppVariables } from "./helpers";

export const folderRoutes = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();

function validPath(path: unknown): path is string {
  if (typeof path !== "string" || !path || path.length > 4096 || /[\\\x00-\x1f\x7f]/.test(path)) return false;
  const parts = path.split("/");
  return parts.length <= 128 && parts.every(p => p.trim() && p !== "." && p !== ".." && p.length <= 255);
}

// Ranges use binary ordering. The next character after "/" is "0".
// This preserves case and treats SQL wildcard characters as literal names.
const children = "path >= ? AND path < ?";
const range = (path: string) => [path + "/", path + "0"];
const subtree = `(path=? OR (${children}))`;

folderRoutes.on(["POST", "PATCH", "DELETE"], "/", async c => {
  const auth = c.get("auth");
  const db = c.env.DB;
  const drive = await resolveDrive(db, auth.workspaceId, c.req.param("driveId")!);
  if (!drive) return c.json({error:"not_found"},404);
  const id = drive.id;
  const body = await c.req.json<{path?:string; to?:string; recursive?:boolean; exist_ok?:boolean}>().catch(() => null);
  if (!body || !validPath(body.path) || (c.req.method === "PATCH" && !validPath(body.to))) {
    return c.json({error:"invalid_path",message:"Use folder names separated by a slash. Leave out empty names, . and .."},400);
  }
  const path = body.path;
  const blocked = {error:"forbidden",message:"You do not have permission to change this folder."};
  const collision = {error:"already_exists",message:"A file or folder already uses that name. Choose another name."};
  const now = new Date().toISOString();
  const writable = (p: string) => checkSandboxWriteAllowed(auth, id, p).allowed;
  if (!writable(path)) return c.json(blocked,403);
  const ancestors = (p: string) => parentPaths(p).filter(v => !auth.scopedFolderPrefix ||
    v === auth.scopedFolderPrefix || v.startsWith(auth.scopedFolderPrefix + "/"));
  const allowed = async (paths: string[]) =>
    paths.every(writable) && await canWritePaths(db, auth, id, paths);
  const announce = async (type: "folder.created" | "folder.deleted", name: string) => {
    await c.env.DRIVE_COORDINATOR.getByName(id).publishEvent({
      type, drive_id:id, document_id:"", path:name, revision:0, actor:auth.actor,
    });
    await recordAudit(db, auth, type, id, null, {path:name});
  };
  if (c.req.method === "POST") {
    const tree = [...ancestors(path),path];
    if (!await allowed(tree)) return c.json(blocked,403);
    // Create parents and leaf together. Concurrent creates have one winner.
    const inserted = await db.prepare(
      `INSERT OR IGNORE INTO drive_folders (drive_id,path,created_at)
       SELECT ?,value,? FROM json_each(?) WHERE NOT EXISTS
       (SELECT 1 FROM files WHERE drive_id=? AND deleted_at IS NULL AND path IN (SELECT value FROM json_each(?)))
       AND (? OR (NOT EXISTS (SELECT 1 FROM drive_folders WHERE drive_id=? AND path=?)
       AND NOT EXISTS (SELECT 1 FROM files WHERE drive_id=? AND deleted_at IS NULL AND ${children})))
       RETURNING path`
    ).bind(id,now,JSON.stringify(tree),id,JSON.stringify([...parentPaths(path),path]),
      Number(body.exist_ok === true),id,path,id,...range(path)).all<{path:string}>();
    if (!inserted.results.length) {
      if (body.exist_ok === true && await db.prepare("SELECT 1 FROM drive_folders WHERE drive_id=? AND path=?").bind(id,path).first()) {
        return c.json({path,created:false});
      }
      return c.json(collision,409);
    }
    await announce("folder.created",path);
    return c.json({path,created:true},201);
  }

  const source = [id,path,...range(path)];
  const dirs = (await db.prepare(`SELECT path FROM drive_folders WHERE drive_id=? AND ${subtree}`)
    .bind(...source).all<{path:string}>()).results.map(d => d.path);
  if (c.req.method === "DELETE") {
    if (!dirs.length) return c.json({error:"not_found"},404);
    if (!await allowed(dirs)) return c.json(blocked,403);
    // A folder operation never deletes a file, including files hidden by ACLs.
    const removed = await db.prepare(
      `DELETE FROM drive_folders WHERE drive_id=? AND path IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (SELECT 1 FROM files WHERE drive_id=? AND deleted_at IS NULL AND ${children})
       AND NOT EXISTS (SELECT path FROM drive_folders WHERE drive_id=? AND ${children}
         EXCEPT SELECT value FROM json_each(?))`
    ).bind(id,JSON.stringify(dirs),id,...range(path),id,...range(path),
      JSON.stringify(body.recursive === true ? dirs : [])).run();
    if (!removed.meta.changes) return c.json({error:"not_empty",message:"Only empty folders can be removed."},409);
    await announce("folder.deleted",path);
    return c.json({path,deleted:true});
  }

  // Finder creates an untitled folder and immediately renames it. Move
  // paths in D1 without downloading, rewriting or deleting any file content.
  const to = body.to!;
  if (to === path || to.startsWith(path + "/") || path.startsWith(to + "/")) return c.json(collision,409);
  if (!writable(to)) return c.json(blocked,403);
  const files = (await db.prepare(`SELECT path FROM files WHERE drive_id=? AND deleted_at IS NULL AND ${children}`)
    .bind(id,...range(path)).all<{path:string}>()).results.map(f => f.path);
  if (!files.length && !dirs.length) return c.json({error:"not_found"},404);
  const paths = [path,...dirs,...files];
  const target = paths.map(p => to + p.slice(path.length));
  if (!target.every(validPath)) return c.json({error:"invalid_path",message:"Destination path is too long."},400);
  if (!await allowed([...paths,...ancestors(to),...target])) return c.json(blocked,403);
  if (files.length) {
    const policies = await db.prepare(`SELECT folder_prefix FROM approval_policies WHERE drive_id=? AND enabled=1
      AND (require_on_write=1 OR require_on_bulk_delete=1)
      AND (applies_to='all' OR (applies_to='sandbox' AND ?) OR (applies_to='non_admin' AND ?))`)
      .bind(id,Number(auth.tokenType==="sandbox_token"),Number(auth.role!=="admin")).all<{folder_prefix:string}>();
    if (policies.results.some(({folder_prefix:p}) => !p || [...paths,...target].some(v => v===p || v.startsWith(p+"/")))) {
      return c.json({error:"approval_required",message:"This folder contains files that need approval."},403);
    }
  }
  // The fresh ID conditions every later statement on the same commit.
  // Reject new children that have not passed the permission checks above.
  const moveId = crypto.randomUUID();
  const moved = "EXISTS (SELECT 1 FROM drive_folders WHERE drive_id=? AND path=? AND id=?)";
  const guard = [id,to,moveId];
  const [saved] = await db.batch([
    db.prepare(`INSERT INTO drive_folders (drive_id,path,created_at,id)
      SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM drive_folders WHERE drive_id=? AND ${subtree})
      AND NOT EXISTS (SELECT 1 FROM files WHERE drive_id=? AND deleted_at IS NULL AND
        (path IN (SELECT value FROM json_each(?)) OR (${children})))
      AND NOT EXISTS (SELECT path FROM drive_folders WHERE drive_id=? AND ${subtree} EXCEPT SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT path FROM files WHERE drive_id=? AND deleted_at IS NULL AND ${children} EXCEPT SELECT value FROM json_each(?))
      AND (SELECT count(*) FROM drive_folders WHERE drive_id=? AND ${subtree})=?
      AND (SELECT count(*) FROM files WHERE drive_id=? AND deleted_at IS NULL AND ${children})=?`)
      .bind(id,to,now,moveId,id,to,...range(to),id,JSON.stringify([...parentPaths(to),to]),...range(to),
        ...source,JSON.stringify(dirs),id,...range(path),JSON.stringify(files),...source,dirs.length,id,...range(path),files.length),
    db.prepare(`INSERT OR IGNORE INTO drive_folders (drive_id,path,created_at)
      SELECT ?,value,? FROM json_each(?) WHERE ${moved}`).bind(id,now,JSON.stringify(ancestors(to)),...guard),
    db.prepare(`UPDATE files SET path=? || substr(path,length(?)+1),
      folder_id=? || substr(path,length(?)+1,length(path)-length(?)-length(filename)-1), updated_at=?
      WHERE drive_id=? AND deleted_at IS NULL AND ${children} AND ${moved}`)
      .bind(to,path,to,path,path,now,id,...range(path),...guard),
    db.prepare(`UPDATE drive_folders SET path=? || substr(path,length(?)+1)
      WHERE drive_id=? AND ${children} AND ${moved}`).bind(to,path,id,...range(path),...guard),
    db.prepare(`DELETE FROM drive_folders WHERE drive_id=? AND path=? AND ${moved}`).bind(id,path,...guard),
  ]);
  if (!saved.meta.changes) return c.json(collision,409);
  const stub = c.env.DRIVE_COORDINATOR.getByName(id);
  if (files.length) await stub.moveFolderIndex(path,to);
  await announce("folder.deleted",path);
  await announce("folder.created",to);
  return c.json({path:to,moved:true});
});
