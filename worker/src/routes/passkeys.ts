import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { sha256Hex } from "../auth";
import type { AuthContext, ApiKeyRole } from "../types";
import { recordAudit, type AppBindings, type AppContext, type AppVariables } from "./helpers";

type Bindings = { Bindings: AppBindings; Variables: AppVariables };
export const publicPasskeys = new Hono<Bindings>();
export const accountPasskeys = new Hono<Bindings>();
const sessionCookie = "__Host-od-session";
const challengeCookie = "__Host-od-challenge";
const cookie = { path: "/", secure: true, httpOnly: true, sameSite: "Strict" } as const;
const rejected = { error: "invalid_passkey", message: "Could not verify that passkey. Try again or use your recovery card." };
const maxKeys = 10;

// Runs before both public and protected auth routes. The RP is the console
// host, never a domain or an origin supplied in a request body.
publicPasskeys.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  const url = new URL(c.req.url);
  if ((url.protocol !== "https:" && url.hostname !== "localhost") ||
      (c.req.method !== "GET" && c.req.header("Origin") !== url.origin)) {
    return c.json({ error: "forbidden", message: "Use the secure OpenDrive site." }, 403);
  }
  await next();
});
publicPasskeys.use("*", bodyLimit({ maxSize: 64 * 1024 }));

// Neither a cookie alone nor a marker in a URL or Authorization header is
// sufficient. The marker also prevents an old tab using a new user's session.
export async function browserSession(c: AppContext, marker: string): Promise<AuthContext | null> {
  const url = new URL(c.req.url);
  const origin = c.req.header("Origin");
  if (origin ? origin !== url.origin :
      (c.req.method !== "GET" && c.req.method !== "HEAD") ||
      (!c.req.header("Authorization") && c.req.header("Sec-Fetch-Site") !== "same-origin")) return null;
  const value = getCookie(c, sessionCookie);
  if (!value || !/^od_session_[0-9a-f-]{36}$/.test(marker) || !value.startsWith(marker + ".")) return null;
  const sessionHash = await sha256Hex(value);
  const row = await c.env.DB.prepare(
    `SELECT k.id,k.workspace_id,k.role,k.name,p.id AS passkey_id,s.expires_at
     FROM browser_sessions s JOIN passkeys p ON p.id=s.passkey_id JOIN api_keys k ON k.id=p.key_id
     WHERE s.session_hash=? AND s.expires_at>? AND p.origin=? AND k.revoked_at IS NULL`
  ).bind(sessionHash, Date.now(), url.origin).first<{
    id: string; workspace_id: string; role: ApiKeyRole; name: string; passkey_id: string; expires_at: number;
  }>();
  if (!row) return null;
  return {
    tokenType: "api_key", tokenId: row.id, passkeyId: row.passkey_id, sessionHash,
    workspaceId: row.workspace_id, role: row.role, actor: "key:" + row.name,
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

// A null key_id is a sign-in challenge. Registration binds the challenge
// to the exact key that started it. DELETE RETURNING consumes it once.
async function issue(c: AppContext, challenge: string, keyId: string | null = null, handle: string | null = null) {
  const id = crypto.randomUUID();
  const db = c.env.DB;
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM passkey_challenges WHERE expires_at<=?").bind(now),
    db.prepare("DELETE FROM browser_sessions WHERE expires_at<=?").bind(now),
    db.prepare("INSERT INTO passkey_challenges (id,challenge,origin,key_id,user_handle,expires_at) VALUES (?,?,?,?,?,?)")
      .bind(id, challenge, new URL(c.req.url).origin, keyId, handle, now + 180_000),
  ]);
  setCookie(c, challengeCookie, id, { ...cookie, maxAge: 180 });
}

async function consume(c: AppContext, keyId: string | null = null) {
  const id = getCookie(c, challengeCookie);
  if (!id) return null;
  setCookie(c, challengeCookie, "", { ...cookie, maxAge: 0 });
  return c.env.DB.prepare(
    `DELETE FROM passkey_challenges WHERE id=? AND origin=? AND key_id IS ? AND expires_at>?
     RETURNING challenge,user_handle`
  ).bind(id, new URL(c.req.url).origin, keyId, Date.now()).first<{challenge: string; user_handle: string | null}>();
}

publicPasskeys.post("/login/options", async (c) => {
  const options = await generateAuthenticationOptions({
    rpID: new URL(c.req.url).hostname, userVerification: "required", timeout: 120_000,
  });
  await issue(c, options.challenge);
  return c.json(options);
});

publicPasskeys.post("/login/verify", async (c) => {
  const state = await consume(c);
  const body = await c.req.json<{ response: AuthenticationResponseJSON; remember: boolean }>().catch(() => null);
  const response = body?.response;
  if (!state || !response || typeof response.id !== "string" || !response.response?.userHandle) {
    return c.json(rejected, 400);
  }
  const url = new URL(c.req.url);
  const db = c.env.DB;
  const key = await db.prepare(
    `SELECT p.public_key,p.counter,p.user_handle FROM passkeys p JOIN api_keys k ON p.key_id=k.id
     WHERE p.id=? AND p.origin=? AND k.revoked_at IS NULL`
  ).bind(response.id, url.origin).first<{ public_key: string; counter: number; user_handle: string }>();
  if (!key || key.user_handle !== response.response.userHandle) return c.json(rejected, 400);
  const result = await verifyAuthenticationResponse({
    response, expectedChallenge: state.challenge, expectedOrigin: url.origin, expectedRPID: url.hostname,
    requireUserVerification: true,
    credential: { id: response.id, publicKey: isoBase64URL.toBuffer(key.public_key), counter: key.counter },
  }).catch(() => null);
  if (!result?.verified) return c.json(rejected, 400);
  const updated = await db.prepare(
    "UPDATE passkeys SET counter=?,last_used_at=? WHERE id=? AND counter=? RETURNING id"
  ).bind(result.authenticationInfo.newCounter, new Date().toISOString(), response.id, key.counter).first();
  if (!updated) return c.json(rejected, 400);

  const marker = "od_session_" + crypto.randomUUID();
  const value = marker + "." + crypto.randomUUID() + crypto.randomUUID();
  const previous = getCookie(c, sessionCookie);
  const remember = body?.remember === true;
  const seconds = remember ? 30 * 86400 : 12 * 3600;
  const [, inserted] = await db.batch([
    db.prepare("DELETE FROM browser_sessions WHERE session_hash=?").bind(previous ? await sha256Hex(previous) : ""),
    db.prepare(
      `INSERT INTO browser_sessions (session_hash,passkey_id,expires_at)
       SELECT ?,p.id,? FROM passkeys p JOIN api_keys k ON p.key_id=k.id WHERE p.id=? AND k.revoked_at IS NULL`
    ).bind(await sha256Hex(value), Date.now() + seconds * 1000, response.id),
  ]);
  if (inserted.meta.changes !== 1) return c.json(rejected, 400);
  setCookie(c, sessionCookie, value, { ...cookie, ...(remember ? { maxAge: seconds } : {}) });
  return c.json({ marker });
});

publicPasskeys.post("/logout", async (c) => {
  const value = getCookie(c, sessionCookie);
  const id = getCookie(c, challengeCookie);
  if (value) await c.env.DB.prepare("DELETE FROM browser_sessions WHERE session_hash=?").bind(await sha256Hex(value)).run();
  if (id) await c.env.DB.prepare("DELETE FROM passkey_challenges WHERE id=?").bind(id).run();
  setCookie(c, sessionCookie, "", { ...cookie, maxAge: 0 });
  setCookie(c, challengeCookie, "", { ...cookie, maxAge: 0 });
  return c.json({ ok: true });
});

accountPasskeys.use("*", async (c, next) => {
  const auth = c.get("auth");
  if (auth.tokenType !== "api_key" || auth.tokenId.startsWith("sso_") ||
      (auth.passkeyId && c.req.method !== "GET")) {
    return c.json({ error: "forbidden", message: "Sign in with your recovery card or workspace key to manage passkeys." }, 403);
  }
  await next();
});

accountPasskeys.get("/passkeys", async (c) => {
  const auth = c.get("auth");
  const rows = await c.env.DB.prepare(
    "SELECT id,label,created_at,last_used_at FROM passkeys WHERE key_id=? AND origin=? ORDER BY created_at"
  ).bind(auth.tokenId, new URL(c.req.url).origin).all();
  return c.json({ passkeys: rows.results, current: auth.passkeyId ?? null });
});

accountPasskeys.post("/register/options", async (c) => {
  const { tokenId } = c.get("auth");
  const url = new URL(c.req.url);
  const db = c.env.DB;
  const key = await db.prepare(
    `SELECT k.name,w.name AS workspace FROM api_keys k JOIN workspaces w ON k.workspace_id=w.id
     WHERE k.id=? AND k.revoked_at IS NULL`
  ).bind(tokenId).first<{name: string; workspace: string}>();
  if (!key) return c.json(rejected, 403);
  const existing = await db.prepare("SELECT id FROM passkeys WHERE key_id=? AND origin=?")
    .bind(tokenId, url.origin).all<{ id: string }>();
  if (existing.results.length >= maxKeys) {
    return c.json({ error: "limit", message: "Remove an old passkey before adding another." }, 409);
  }
  const options = await generateRegistrationOptions({
    rpName: "OpenDrive", rpID: url.hostname, timeout: 120_000,
    userID: Uint8Array.from(new TextEncoder().encode(await sha256Hex("OpenDrive:" + tokenId))),
    userName: key.workspace + " · " + key.name, userDisplayName: key.workspace + " · " + key.name,
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    excludeCredentials: existing.results.map(({ id }) => ({ id })),
  });
  await issue(c, options.challenge, tokenId, options.user.id);
  return c.json(options);
});

accountPasskeys.post("/register/verify", async (c) => {
  const auth = c.get("auth");
  const state = await consume(c, auth.tokenId);
  const body = await c.req.json<{ response: RegistrationResponseJSON; label: string }>().catch(() => null);
  const label = typeof body?.label === "string" ? body.label.trim() : "";
  if (!state?.user_handle || !body?.response || !label || label.length > 64) return c.json(rejected, 400);
  const url = new URL(c.req.url);
  const result = await verifyRegistrationResponse({
    response: body.response, expectedChallenge: state.challenge, expectedOrigin: url.origin,
    expectedRPID: url.hostname, requireUserPresence: true, requireUserVerification: true,
  }).catch(() => null);
  if (!result?.verified) return c.json(rejected, 400);
  const { credential } = result.registrationInfo;
  if (credential.id !== body.response.id) return c.json(rejected, 400);
  const created = await c.env.DB.prepare(
    `INSERT OR IGNORE INTO passkeys (id,key_id,origin,user_handle,label,public_key,counter,created_at)
     SELECT ?,k.id,?,?,?,?,?,? FROM api_keys k WHERE k.id=? AND k.revoked_at IS NULL AND
       (SELECT COUNT(*) FROM passkeys WHERE key_id=k.id AND origin=?)<?`
  ).bind(credential.id, url.origin, state.user_handle, label, isoBase64URL.fromBuffer(credential.publicKey),
    credential.counter, new Date().toISOString(), auth.tokenId, url.origin, maxKeys).run();
  if (created.meta.changes !== 1) return c.json({ error: "conflict", message: "Could not add this passkey. Try another device." }, 409);
  await recordAudit(c.env.DB, auth, "passkey.add", null, auth.tokenId);
  return c.json({ ok: true }, 201);
});

accountPasskeys.delete("/passkeys/:id", async (c) => {
  const auth = c.get("auth");
  const removed = await c.env.DB.prepare("DELETE FROM passkeys WHERE id=? AND key_id=? AND origin=?")
    .bind(c.req.param("id"), auth.tokenId, new URL(c.req.url).origin).run();
  if (!removed.meta.changes) return c.json({ error: "not_found" }, 404);
  await recordAudit(c.env.DB, auth, "passkey.remove", null, auth.tokenId);
  return c.json({ ok: true });
});
