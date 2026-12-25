import { beforeAll, describe, expect, it } from "vitest";
import { saveRevision } from "../src/file-revision";
import { ensureSchema } from "../src/schema-init";
import { DB, db } from "./sqlite";

const blobs = new Map<string, Uint8Array>();
const counters = new Map<string,number>();
const env = {
  DB,
  DRIVE_COORDINATOR: { getByName: () => ({
    claimRevision({documentId,knownRevision}: {documentId:string; knownRevision:number}) {
      const nextRevision = Math.max(counters.get(documentId) ?? 0, knownRevision) + 1;
      counters.set(documentId, nextRevision);
      return { nextRevision };
    },
  }) },
  BLOBS: {
    put: async (key:string, bytes:Uint8Array) => { blobs.set(key,bytes); },
    delete: async (key:string) => { blobs.delete(key); },
  },
} as unknown as Env;

beforeAll(async () => {
  await ensureSchema(DB);
  db.exec(`
    INSERT INTO organizations VALUES ('org','Demo','demo','2026');
    INSERT INTO workspaces VALUES ('ws','org','Work','work','drive','2026');
    INSERT INTO drives VALUES ('drive','ws','Work','work','','1','2026');
  `);
});
const write = {driveId:"drive",path:"Plan.txt",format:"text/plain",isBinary:false,actor:"demo",summary:"Save"};
const bytes = (text:string) => new TextEncoder().encode(text);

describe("revision commits", () => {
  it("keeps the winning file and history when two writers use the same base", async () => {
    const first = (await saveRevision(env,write,bytes("initial")))!;
    expect(await saveRevision(env,write,bytes("duplicate"))).toBeNull();
    const winner = (await saveRevision(env,{...write,existing:first},bytes("winner")))!;
    expect(await saveRevision(env,{...write,existing:first},bytes("loser"))).toBeNull();
    expect(db.prepare("SELECT revision FROM files").get().revision).toBe(winner.revision);
    expect(db.prepare("SELECT count(*) AS total FROM file_revisions").get().total).toBe(2);
    expect(blobs.size).toBe(2);
    expect(blobs.get(winner.r2_key)).toEqual(bytes("winner"));
    // Simulate an old snapshot and a cold coordinator.
    counters.clear();
    db.prepare("UPDATE files SET revision=?,r2_key=?").run(first.revision,first.r2_key);
    const after = (await saveRevision(env,{...write,existing:first},bytes("next")))!;
    expect(after.revision).toBeGreaterThan(winner.revision);
    expect(blobs.get(winner.r2_key)).toEqual(bytes("winner"));
  });

  it("cannot publish a previously reviewed change, a moved file or a deleted file", async () => {
    const target = {...write,path:"Review.txt"};
    const approval = {id:"closed",reviewer:"admin"};
    expect(await saveRevision(env,{...target,approval},bytes("stale"))).toBeNull();
    const existing = (await saveRevision(env,target,bytes("original")))!;
    expect(await saveRevision(env,{...target,existing,approval},bytes("stale"))).toBeNull();
    db.prepare("UPDATE files SET path='Other.txt' WHERE document_id=?").run(existing.document_id);
    expect(await saveRevision(env,{...target,existing},bytes("moved"))).toBeNull();
    db.prepare("UPDATE files SET path=?,deleted_at='now' WHERE document_id=?").run(target.path,existing.document_id);
    expect(await saveRevision(env,{...target,existing},bytes("deleted"))).toBeNull();
    expect(blobs.get(existing.r2_key)).toEqual(bytes("original"));
  });
});
