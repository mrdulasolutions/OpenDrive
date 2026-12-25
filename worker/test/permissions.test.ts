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
  publishEvent: () => {}, moveFolderIndex: () => {},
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
  it("keeps folder creation, discovery and changes within the permitted drive and prefix", async () => {
    const root = "/v1/drives/drive/";
    const route = root + "folders";
    const writer = await grant(admin);
    const reader = (await (await req("/v1/sandbox-tokens",admin,{access:"read"})).json() as {sandbox_token:{token:string}}).sandbox_token.token;
    const create = (path:string,auth=writer) => req(route,auth,{path});
    for (const path of ["", ".", "Work/../Other", "Work//More","Work/./Bad","Work/ "]) {
      expect((await create(path)).status).toBe(400);
    }
    expect((await create("Work/Denied",reader)).status).toBe(403);
    expect((await create("Workshop")).status).toBe(403);
    expect((await create("Other/Private",admin)).status).toBe(201);
    expect((await create("Work/folder/subfolder")).status).toBe(201);
    expect((await create("Work/folder")).status).toBe(409);
    expect((await req(route,writer,{path:"Work/folder",to:"Other/Public"},"PATCH")).status).toBe(403);
    expect((await req(route,writer,{path:"Work/folder"},"DELETE")).status).toBe(409);
    expect((await req(route,reader,{path:"Work/folder/subfolder"},"DELETE")).status).toBe(403);
    db.exec(`INSERT INTO folder_acls (id,workspace_id,drive_id,folder_prefix,subject_type,subject_value,permission,created_by,created_at)
      VALUES ('folder-rule','ws','drive','Work/folder/subfolder','role','read_write','deny','owner','2026')`);
    try {
      expect((await create("Work/folder/subfolder/child")).status).toBe(403);
      expect((await req(route,writer,{path:"Work/folder",to:"Work/another"},"PATCH")).status).toBe(403);
      expect((await req(route,writer,{path:"Work/folder",recursive:true},"DELETE")).status).toBe(403);
      const listing = await req(root+"files?include_folders=true",writer);
      expect(await listing.json()).toMatchObject({files:[],folders:[{path:"Work"},{path:"Work/folder"}]});
    } finally { db.exec("DELETE FROM folder_acls WHERE id='folder-rule'"); }
  });

  it("restricts pass management by issuing key even with identical display names", async () => {
    const route = "/v1/sandbox-tokens";
    const create = async (role: string) => {
      const response = await req("/v1/keys",admin,{name:"Shared display name",role});
      const {key} = await response.json() as {key:{id:string;secret:string}};
      const issue = await req(route,key.secret,{no_expiry:true});
      const {sandbox_token:pass} = await issue.json() as {sandbox_token:{id:string;token:string}};
      return {key,pass};
    };
    const editor = await create("read_write");
    const reader = await create("read");
    for (const [self,other] of [[editor,reader],[reader,editor]]) {
      expect(await (await req("/v1/keys",self.key.secret)).json()).toMatchObject({keys:[{id:self.key.id}]});
      expect(await (await req(route,self.key.secret)).json()).toMatchObject({sandbox_tokens:[{id:self.pass.id}]});
      expect((await req(route+"/"+other.pass.id,self.key.secret,undefined,"DELETE")).status).toBe(404);
      expect((await req("/v1/workspace",other.pass.token)).status).toBe(200);
    }
    expect((await req(route+"/"+reader.pass.id,reader.key.secret,undefined,"DELETE")).status).toBe(200);
    expect((await req(route+"/"+editor.pass.id,admin,undefined,"DELETE")).status).toBe(200);
    for (const {pass} of [editor,reader]) expect((await req("/v1/workspace",pass.token)).status).toBe(401);
  });

  it("cancels pending mounts on drive lockdown and ends open mounts on key revocation", async () => {
    const created = await req("/v1/keys",admin,{name:"Finder test",role:"read_write"});
    const {key} = await created.json() as {key:{id:string;secret:string}};
    const ticket = async () => {
      const response = await req("/v1/finder",key.secret,{drive_id:"drive",read_only:false});
      expect(response.status).toBe(201);
      return response.json();
    };
    const pending = await ticket();
    expect((await req("/v1/drives/drive/lockdown",admin,{})).status).toBe(200);
    expect((await req("/v1/finder/claim","",pending)).status).toBe(410);
    const open = await req("/v1/finder/claim","",await ticket());
    const {token} = await open.json() as {token:string};
    expect((await req("/v1/workspace",token)).status).toBe(200);
    expect((await req("/v1/keys/"+key.id,admin,undefined,"DELETE")).status).toBe(200);
    expect((await req("/v1/workspace",token)).status).toBe(401);
  });

  it("requires explicit unlimited access and still honors expiry on timed passes", async () => {
    const route = "/v1/sandbox-tokens";
    for (const options of [{ttl_seconds:0},{ttl_seconds:-1},{ttl_seconds:43201},{no_expiry:"true"},
        {no_expiry:true,ttl_seconds:3600},{folder_prefix:"/"},{name:2},{drive_id:5},{folder_prefix:3}]) {
      expect((await req(route,admin,options)).status).toBe(400);
    }
    type CreatedPass = { sandbox_token: { id: string; ttl_seconds: number; token: string } };
    const {sandbox_token: limited} = await (await req(route,admin,{})).json() as CreatedPass;
    expect(limited.ttl_seconds).toBe(3600);
    const {sandbox_token: pass} = await (await req(route,admin,{no_expiry:true,folder_prefix:"Work"})).json() as CreatedPass;
    expect(pass).toMatchObject({access:"read",ttl_seconds:0,expires_at:null});
    const listed = await (await req(route)).json() as { sandbox_tokens: unknown[] };
    expect(listed.sandbox_tokens).toContainEqual(expect.objectContaining({id:pass.id,expires_at:null}));
    expect(JSON.stringify(listed)).not.toContain(pass.token);
    const clock = vi.spyOn(Date,"now").mockReturnValue(Date.now()+366*86400000);
    try {
      expect((await req("/v1/workspace",limited.token)).status).toBe(401);
      expect((await req("/v1/workspace",pass.token)).status).toBe(200);
      expect((await req(route,pass.token,{no_expiry:true})).status).toBe(403);
    } finally { clock.mockRestore(); }
    expect((await req(route+"/"+pass.id,admin,undefined,"DELETE")).status).toBe(200);
    expect((await req("/v1/workspace",pass.token)).status).toBe(401);
  });

  it("ends unlimited passes on key rotation, revocation, member removal and drive lockdown", async () => {
    const issue = async (key: string) => {
      const response = await req("/v1/sandbox-tokens",key,{no_expiry:true});
      return ((await response.json()) as {sandbox_token:{token:string}}).sandbox_token.token;
    };
    for (const rotate of [true,false]) {
      const result = await req("/v1/keys",admin,{name:"web-demo",role:"read"});
      const {key} = await result.json() as {key:{id:string;secret:string}};
      const pass = await issue(key.secret);
      expect((await req("/v1/sandbox-tokens",key.secret,{access:"read_write",no_expiry:true})).status).toBe(403);
      const path = "/v1/keys/"+key.id;
      expect((await req(rotate ? path + "/rotate" : path,admin,undefined,rotate ? "POST" : "DELETE")).ok).toBe(true);
      expect((await req("/v1/workspace",pass)).status).toBe(401);
    }
    const user = await invite("web@example.org");
    const memberPass = await issue(user.key);
    await req("/v1/members/"+user.id,admin,undefined,"DELETE");
    expect((await req("/v1/workspace",memberPass)).status).toBe(401);
    const drivePass = await issue(admin);
    await req("/v1/drives/drive/lockdown",admin,{});
    expect((await req("/v1/workspace",drivePass)).status).toBe(401);
  });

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
    const pass = await grant(user.key);
    const delegated = await req("/v1/drives/drive/events",pass);
    expect(await delegated.json()).toMatchObject({events:[paths[0]]});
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
