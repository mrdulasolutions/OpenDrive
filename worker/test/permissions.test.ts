import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { DB, db } from "./sqlite";
import { ensureSchema } from "../src/schema-init";
import { authenticateRequest, sha256Hex } from "../src/auth";
import { filterReadablePaths } from "../src/governance";

vi.mock("../src/drive-do", () => ({ DriveCoordinator: class {} }));
const origin = "https://drive.example.org";
const admin = "od_key_test_owner";
const paths = [{path:"Work/report.md"}, {path:"Work/HR/pay.md"}, {path:"Other/plan.md"}];
const coordinator = {
  listEvents: () => paths.map((row, seq) => ({...row, seq: seq + 1})),
  listPresence: () => paths, listLeases: () => paths,
  commentPath: () => "Other/plan.md",
};
const env = { DB, DRIVE_COORDINATOR: {getByName: () => coordinator} } as unknown as Env;
const log = vi.spyOn(console, "log").mockImplementation(() => {});
afterAll(() => log.mockRestore());

beforeAll(async () => {
  await ensureSchema(DB);
  db.exec(`
    INSERT INTO organizations VALUES ('org','Demo','demo','2026');
    INSERT INTO workspaces VALUES ('ws','org','Work','work','drive','2026');
    INSERT INTO drives VALUES ('drive','ws','Work','work','','1','2026');
  `);
  db.prepare("INSERT INTO api_keys VALUES ('owner','ws','Owner','test',?,'admin','2026',NULL,NULL)")
    .run(await sha256Hex(admin));
});

function req(path: string, token = admin, body?: unknown, method = body === undefined ? "GET" : "POST") {
  const headers = new Headers({Origin:origin,"Content-Type":"application/json"});
  if (token) headers.set("Authorization", "Bearer " + token);
  return worker.fetch(new Request(origin + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, {} as ExecutionContext);
}

async function invite(email: string, role = "read_write") {
  const res = await req("/v1/members/invite",admin,{email,role,mint_personal_key:true,send_email:false});
  expect(res.status).toBe(201);
  const out = await res.json() as {member:{id:string}; personal_key:{secret:string}; invite_url:string};
  return { id: out.member.id, key: out.personal_key.secret, token: new URL(out.invite_url).searchParams.get("invite")! };
}
const accept = (token: string) => req("/v1/invites/accept","",{token});

async function grant(key: string) {
  const res = await req("/v1/sandbox-tokens",key,{drive_id:"drive",access:"read_write",folder_prefix:"Work"});
  expect(res.status).toBe(201);
  return (await res.json() as {sandbox_token:{token:string}}).sandbox_token.token;
}

describe("workspace policy", () => {
  it("keeps role changes in sync across personal keys, invites and temporary passes", async () => {
    const user = await invite("one@example.org");
    const pass = await grant(user.key);
    const result = await req("/v1/members/" + user.id, admin, {role:"read"}, "PATCH");
    expect(result.status).toBe(200);
    expect(await (await req("/v1/workspace",user.key)).json()).toMatchObject({auth:{role:"read"}});
    expect((await req("/v1/workspace",pass)).status).toBe(401);
    const replies = await Promise.all([accept(user.token),accept(user.token)]);
    expect(replies.map((r) => r.status).sort()).toEqual([200,410]);
    expect(await replies.find((r) => r.ok)!.json()).toMatchObject({api_key:{role:"read"}});
    expect((await req("/v1/drives/drive/comments",user.key,{body:"Test",path:"file.txt"})).status).toBe(403);
  });

  it("returns the same member ID on re-invite and retires old links and keys on removal", async () => {
    const old = await invite("two@example.org");
    const latest = await invite("two@example.org", "read");
    expect(latest.id).toBe(old.id);
    expect((await accept(old.token)).ok).toBe(false);
    expect(await (await req("/v1/workspace",old.key)).json()).toMatchObject({auth:{role:"read"}});
    expect((await req("/v1/members/" + old.id,admin,undefined,"DELETE")).status).toBe(200);
    expect((await accept(latest.token)).ok).toBe(false);
    for (const key of [old.key,latest.key]) expect((await req("/v1/workspace",key)).status).toBe(401);
    expect((await req("/v1/keys",admin,{name:"user:two@example.org"})).status).toBe(400);
  });

  it("uses filtered polling for folder passes and limits collaboration to permitted files", async () => {
    const pass = await grant(admin);
    const base = "/v1/drives/drive/";
    const stream = await req(base+"browser-ticket",pass,{kind:"events"});
    expect(await stream.json()).toEqual({poll:true});
    for (const name of ["shares","snapshots","webhooks","acls","blackboard","approval-policies"]) {
      expect((await req(base+name,pass)).status).toBe(403);
    }
    for (const name of ["events","presence","leases"]) {
      expect(await (await req(base+name,pass)).json()).toMatchObject({[name]:paths.slice(0,2)});
    }
    expect((await req(base+"comments/thread/reply",pass,{body:"Test"})).status).toBe(403);
    expect((await req(base+"comments/thread",pass,{status:"resolved"},"PATCH")).status).toBe(403);
    expect((await req(base+"presence",pass,{path:paths[2].path})).status).toBe(403);
  });

  it("applies email folder rules to personal workspace keys", async () => {
    const user = await invite("three@example.org");
    const auth = await authenticateRequest(new Request(origin,{headers:{Authorization:"Bearer "+user.key}}),DB);
    expect(auth).toBeTruthy();
    db.exec(`INSERT INTO folder_acls (id,workspace_id,drive_id,folder_prefix,subject_type,subject_value,permission,created_by,created_at)
      VALUES ('acl','ws','drive','Work/HR','email','three@example.org','deny','admin','2026')`);
    expect(await filterReadablePaths(DB,auth!,"drive",paths)).toEqual([paths[0],paths[2]]);
    const response = await req("/v1/drives/drive/events",user.key);
    expect(await response.json()).toMatchObject({events:[paths[0],paths[2]],latest_seq:3});
    db.exec("DELETE FROM folder_acls");
  });

  it("binds one-use browser tickets to a resource and checks the key again", async () => {
    const user = await invite("four@example.org");
    const ticket = async () => {
      const res = await req("/v1/drives/drive/browser-ticket",user.key,{kind:"download",document_id:"doc_demo"});
      const data = await res.json() as {path:string;ticket:string};
      return data.path + "?raw=1&ticket=" + data.ticket;
    };
    const url = await ticket();
    expect((await req(url.replace("doc_demo","doc_other"),"")).status).toBe(401);
    // An absent file reaches the standard authenticated 404 handler once.
    expect((await req(url,"")).status).toBe(404);
    expect((await req(url,"")).status).toBe(401);
    const expired = await ticket();
    db.exec("UPDATE browser_tickets SET expires_at=0");
    expect((await req(expired,"")).status).toBe(401);
    const revoked = await ticket();
    await req("/v1/members/"+user.id,admin,undefined,"DELETE");
    expect((await req(revoked,"")).status).toBe(401);
    expect((await req("/v1/workspace?token="+admin,"")).status).toBe(401);
  });

  it("keeps share identifiers out of application logs and API responses out of caches", async () => {
    const sample = "od_shr_exampleonly";
    const res = await req("/s/"+sample+"/info","");
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(JSON.stringify(log.mock.calls)).not.toContain(sample);
    expect((await req("/v1/missing")).status).toBe(404);
  });
});
