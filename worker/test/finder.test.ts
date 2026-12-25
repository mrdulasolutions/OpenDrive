import { Hono } from "hono";
import { beforeAll, describe, expect, it } from "vitest";
import { authenticateRequest } from "../src/auth";
import { claimFinder, finderRoutes } from "../src/routes/finder";
import { ensureSchema } from "../src/schema-init";
import type { AppBindings, AppVariables } from "../src/routes/helpers";
import type { AuthContext } from "../src/types";

// Exercise the production SQL, including the transactional single-use claim.
// Node's built-in SQLite is available in CI. It is outside the Worker types.
const sqlite: string = "node:sqlite";
const { DatabaseSync } = await import(sqlite);
const db = new DatabaseSync(":memory:");
function prepare(sql: string, params: unknown[] = []) {
  function execute() {
    const results = db.prepare(sql).all(...params);
    return { results, meta: db.prepare("SELECT changes() AS changes").get() };
  }
  return {
    bind: (...args: unknown[]) => prepare(sql, args),
    all: execute, run: execute, first: () => execute().results[0] ?? null,
  };
}
const DB = {
  prepare,
  batch: (statements: ReturnType<typeof prepare>[]) => {
    db.exec("BEGIN");
    try {
      const results = statements.map((s) => s.run());
      db.exec("COMMIT");
      return results;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
} as unknown as D1Database;

const owner: AuthContext = {
  tokenType: "api_key", tokenId: "k1", workspaceId: "w1", actor: "key:demo", role: "admin",
};

beforeAll(async () => {
  await ensureSchema(DB);
  db.exec(`
    INSERT INTO organizations VALUES ('o1','Demo','demo','2026');
    INSERT INTO workspaces VALUES ('w1','o1','Work','work',NULL,'2026');
    INSERT INTO drives VALUES ('d1','w1','Team Files','team','','1','2026');
    INSERT INTO api_keys VALUES ('k1','w1','demo','p','hash','admin','2026',NULL,NULL);
  `);
});

function request(path: string, body?: unknown, auth = owner) {
  const app = new Hono<{ Bindings: AppBindings; Variables: AppVariables }>();
  app.post("/v1/finder/claim", claimFinder);
  app.use("*", async (c, next) => { c.set("auth", auth); await next(); });
  app.route("/v1/finder", finderRoutes);
  return app.request("/v1/finder" + path, body === undefined ? {} : {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
  }, { DB } as Env);
}
async function issue(read_only = false) {
  const res = await request("", { drive_id: "d1", read_only });
  expect(res.status).toBe(201);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return await res.json() as {ticket: string; id: string};
}
function authenticate(token: string) {
  return authenticateRequest(new Request("https://example.org", { headers: { Authorization: "Bearer " + token } }), DB);
}

describe("Finder connections", () => {
  it("binds the grant to a drive, honors read-only, consumes a ticket once and revokes on eject", async () => {
    const {ticket,id} = await issue(true);
    expect(await authenticate(ticket)).toBeNull();
    expect((await request("/" + id, undefined, {...owner,tokenId:"another"})).status).toBe(410);
    const claim = await request("/claim", {ticket});
    expect(claim.status).toBe(200);
    const body = await claim.json() as {token:string};
    expect(body).toMatchObject({id,drive_id:"d1",access:"read",name:"Team Files",slug:"team"});
    expect((await request("/claim", {ticket})).status).toBe(410);
    const auth = (await authenticate(body.token))!;
    expect(auth).toMatchObject({role:"read",scopedDriveId:"d1",tokenType:"sandbox_token"});
    expect((await request("/" + id + "/result", {state:"mounted"}, owner)).status).toBe(403);
    expect((await request("/" + id + "/result", {state:"mounted"}, auth)).status).toBe(200);
    expect(await (await request("/" + id)).json()).toEqual({state:"mounted"});
    expect((await request("/" + id + "/close", {}, auth)).status).toBe(200);
    expect(await authenticate(body.token)).toBeNull();
  });

  it("rejects invalid scopes and access escalation", async () => {
    const args = { drive_id: "d1", read_only: false };
    expect((await request("", args, {...owner,role:"read"})).status).toBe(403);
    expect((await request("", args, {...owner,tokenType:"sandbox_token"})).status).toBe(403);
    expect((await request("", args, {...owner,workspaceId:"w2"})).status).toBe(404);
    expect((await request("", {...args,read_only:"false"})).status).toBe(400);
    expect((await request("/claim", {ticket:"not-a-ticket"})).status).toBe(410);
  });

  it("rejects expired requests and revoked parent keys", async () => {
    const first = await issue();
    db.prepare("UPDATE finder_requests SET expires_at='2000' WHERE id=?").run(first.id);
    expect((await request("/claim",first)).status).toBe(410);
    const second = await issue();
    db.exec("UPDATE api_keys SET revoked_at='now'");
    try { expect((await request("/claim", second)).status).toBe(410); }
    finally { db.exec("UPDATE api_keys SET revoked_at=NULL"); }
  });

  it("retires credentials after opening an existing volume", async () => {
    const {ticket,id} = await issue();
    const {token} = await (await request("/claim", {ticket})).json() as {token:string};
    const auth = (await authenticate(token))!;
    expect(auth.role).toBe("read_write");
    expect((await request("/" + id + "/result", {state:"opened"}, auth)).status).toBe(200);
    expect(await authenticate(token)).toBeNull();
  });
});
