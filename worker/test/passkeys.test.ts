import { beforeAll, describe, expect, it, vi } from "vitest";
import { isoBase64URL as b64, isoCBOR } from "@simplewebauthn/server/helpers";
import { sha256Hex } from "../src/auth";
import { ensureSchema } from "../src/schema-init";
import { db, DB } from "./sqlite";
import worker from "../src/index";

vi.mock("../src/drive-do", () => ({ DriveCoordinator: class {} }));

const host = "drive.example.org";
const site = "https://" + host;
const owner = "od_key_test_owner";
const other = "od_key_test_other";
const temporary = "od_sbx_temporary";
const nodeCrypto: string = "node:crypto";
const { generateKeyPairSync, sign, createHash } = await import(nodeCrypto);
const hash = (text: string) => new Uint8Array(createHash("sha256").update(text).digest());

beforeAll(async () => {
  await ensureSchema(DB);
  db.exec(`
    INSERT INTO organizations VALUES ('o','Demo','demo','2026');
    INSERT INTO workspaces VALUES ('w','o','Work','work',NULL,'2026');
    INSERT INTO drives VALUES ('d','w','Demo','demo','','1','2026');
  `);
  for (const key of [owner, other]) {
    db.prepare("INSERT INTO api_keys VALUES (?, 'w', ?, 'demo', ?, 'read', '2026', NULL, NULL)")
      .run(key.slice(-5), key.slice(-5), await sha256Hex(key));
  }
  db.prepare(`INSERT INTO sandbox_tokens
    (id,workspace_id,drive_id,folder_prefix,name,prefix,token_hash,access,ttl_seconds,expires_at,created_by,created_at)
    VALUES ('s','w','d','','test','p',?,'read',3600,'2099-01-01','demo','2026')`).run(await sha256Hex(temporary));
});

function request(path: string, options: {
  token?: string; cookie?: string; data?: unknown; method?: string; origin?: string;
} = {}) {
  const headers = new Headers({ "Content-Type": "application/json" });
  const method = options.method || "POST";
  if (options.origin || method !== "GET") headers.set("Origin", options.origin ?? site);
  if (options.cookie) headers.set("Cookie", options.cookie);
  if (options.token) headers.set("Authorization", "Bearer " + options.token);
  return worker.fetch(new Request(site + "/v1/" + path, {
    method, headers, body: method === "GET" ? undefined : JSON.stringify(options.data ?? {}),
  }), { DB } as Env, {} as ExecutionContext);
}

function cookie(res: Response, name: string) {
  const header = res.headers.getSetCookie().find((s) => s.startsWith("__Host-od-" + name + "="));
  expect(header).toContain("Secure");
  expect(header).toContain("HttpOnly");
  expect(header).toContain("SameSite=Strict");
  return header!.split(";")[0];
}

// A test authenticator produces real ES256 WebAuthn responses. All private
// keys are ephemeral and only used here. The production verifier runs unmocked.
async function registration() {
  const start = await request("auth/register/options", { token: owner });
  expect(start.status).toBe(200);
  const opts = await start.json() as { challenge: string; user: {id: string} };
  expect(opts).toMatchObject({ rp: { id: host }, authenticatorSelection: { residentKey: "required", userVerification: "required" } });
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const cose = isoCBOR.encode(new Map<number, number | Uint8Array>([
    [1, 2], [3, -7], [-1, 1], [-2, b64.toBuffer(x)], [-3, b64.toBuffer(y)],
  ]));
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const id = b64.fromBuffer(raw);
  const authData = new Uint8Array([...hash(host), 0x45, 0,0,0,0, ...new Uint8Array(16), 0,raw.length, ...raw, ...cose]);
  const attestation = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, string>>([
    ["fmt", "none"], ["attStmt", new Map()], ["authData", authData],
  ]));
  const clientData = JSON.stringify({ type: "webauthn.create", challenge: opts.challenge, origin: site });
  const data = { label: "Spare key", response: { id, rawId: id, type: "public-key", clientExtensionResults: {},
    response: { clientDataJSON: b64.fromUTF8String(clientData), attestationObject: b64.fromBuffer(attestation) } } };
  const register = (token = owner) => request("auth/register/verify", { token, cookie: cookie(start, "challenge"), data });
  async function assertion(counter = 0, flags = 5, origin = site) {
    const res = await request("auth/login/options");
    const { challenge } = await res.json() as {challenge: string};
    const client = JSON.stringify({ type: "webauthn.get", challenge, origin });
    const auth = new Uint8Array([...hash(host), flags, 0,0,0,counter]);
    const signature = sign("sha256", new Uint8Array([...auth, ...hash(client)]), privateKey);
    const response = { id, rawId: id, type: "public-key", clientExtensionResults: {}, response: {
      clientDataJSON: b64.fromUTF8String(client), authenticatorData: b64.fromBuffer(auth),
      signature: b64.fromBuffer(signature), userHandle: opts.user.id,
    }};
    return { cookie: cookie(res, "challenge"), data: {response, remember: true} };
  }
  async function login(counter = 0) {
    const args = await assertion(counter);
    const res = await request("auth/login/verify", args);
    expect(res.status).toBe(200);
    const json = await res.json() as {marker: string};
    expect(Object.keys(json)).toEqual(["marker"]);
    const session = cookie(res, "session");
    expect(res.headers.getSetCookie().join(" ")).toContain("Max-Age=2592000");
    return { args, token: json.marker, cookie: session };
  }
  return { register, assertion, login, id };
}

const workspace = (s: {token?: string; cookie?: string; origin?: string}) =>
  request("workspace", { ...s, method: "GET" });

describe("passwordless console access", () => {
  it("rejects untrusted origins, temporary passes, swapped owners and challenge replay", async () => {
    expect((await request("auth/login/options", {origin: "https://other.example.org"})).status).toBe(403);
    expect((await request("auth/register/options", {token: temporary})).status).toBe(403);
    expect((await request("auth/register/options")).status).toBe(401);
    const key = await registration();
    expect((await key.register(other)).status).toBe(400);
    expect((await key.register()).status).toBe(201);
    expect((await key.register()).status).toBe(400);
    const session = await key.login();
    expect((await request("auth/login/verify", session.args)).status).toBe(400);
    expect((await request("auth/register/options", session)).status).toBe(403);
    expect((await request("auth/passkeys/" + key.id, {...session, method: "DELETE"})).status).toBe(403);
    expect((await request("auth/passkeys/" + key.id, {token: other, method: "DELETE"})).status).toBe(404);
  });

  it("checks device verification, origin, challenge expiry, handle, signature and counter", async () => {
    const key = await registration();
    expect((await key.register()).status).toBe(201);
    const badHandle = await key.assertion();
    badHandle.data.response.response.userHandle = "AAAA";
    expect((await request("auth/login/verify", badHandle)).status).toBe(400);
    const badSignature = await key.assertion();
    badSignature.data.response.response.signature = "AAAA";
    expect((await request("auth/login/verify", badSignature)).status).toBe(400);
    expect((await request("auth/login/verify", await key.assertion(0,1))).status).toBe(400);
    expect((await request("auth/login/verify", await key.assertion(0,5,"https://other.example.org"))).status).toBe(400);
    const expired = await key.assertion();
    db.exec("UPDATE passkey_challenges SET expires_at=0");
    expect((await request("auth/login/verify", expired)).status).toBe(400);
    await key.login(1);
    expect((await request("auth/login/verify", await key.assertion(1))).status).toBe(400);
  });

  it("keeps browser access separate, signs out server-side and preserves recovery", async () => {
    const key = await registration();
    expect((await key.register()).status).toBe(201);
    const s = await key.login();
    expect(await (await workspace(s)).json()).toMatchObject({auth: {role: "read", token_id: "owner"}});
    expect((await workspace({token: s.token})).status).toBe(401);
    expect((await workspace({cookie: s.cookie})).status).toBe(401);
    expect((await workspace({...s, origin: "https://other.example.org"})).status).toBe(401);
    const list = await request("auth/passkeys", {...s, method: "GET"});
    expect(await list.json()).toMatchObject({current: key.id});
    const out = await request("auth/logout", s);
    expect(out.headers.getSetCookie().join(" ")).toContain("Max-Age=0");
    expect((await workspace(s)).status).toBe(401);
    expect((await workspace({token: owner})).status).toBe(200);
    const again = await key.login();
    expect((await request("auth/passkeys/" + key.id, {token: owner, method: "DELETE"})).status).toBe(200);
    expect((await workspace(again)).status).toBe(401);
    expect((await request("auth/login/verify", await key.assertion())).status).toBe(400);
  });

  it("keeps short sessions off disk and preserves Finder permissions", async () => {
    const key = await registration();
    expect((await key.register()).status).toBe(201);
    const args = await key.assertion();
    args.data.remember = false;
    const login = await request("auth/login/verify", args);
    const session = cookie(login, "session");
    const header = login.headers.getSetCookie().find((s) => s.startsWith(session));
    expect(header).not.toMatch(/Max-Age|Expires/);
    const { marker } = await login.json() as { marker: string };
    const user = {token: marker, cookie: session};
    const ws = await workspace(user);
    expect(ws.headers.get("Cache-Control")).toContain("no-store");
    const { auth } = await ws.json() as { auth: {expires_at: string} };
    expect(Date.parse(auth.expires_at) - Date.now()).toBeLessThanOrEqual(12 * 3600_000);
    expect((await request("finder", {...user, data: {drive_id: "d", read_only: false}})).status).toBe(403);
    expect((await request("finder", {...user, data: {drive_id: "d", read_only: true}})).status).toBe(201);
    const replacement = await key.assertion();
    replacement.cookie += "; " + session;
    expect((await request("auth/login/verify", replacement)).status).toBe(200);
    expect((await workspace(user)).status).toBe(401);
  });

  it("honors session expiry, updated roles and parent key revocation", async () => {
    const key = await registration();
    expect((await key.register()).status).toBe(201);
    const expired = await key.login();
    db.exec("UPDATE browser_sessions SET expires_at=0");
    expect((await workspace(expired)).status).toBe(401);
    const active = await key.login();
    db.exec("UPDATE api_keys SET role='read_write' WHERE id='owner'");
    expect(await (await workspace(active)).json()).toMatchObject({auth: {role: "read_write"}});
    db.exec("UPDATE api_keys SET revoked_at='now' WHERE id='owner'");
    expect((await workspace(active)).status).toBe(401);
    expect((await request("auth/login/verify", await key.assertion())).status).toBe(400);
  });
});
