import { compileGlob } from "./glob";
import { validateHttpsIssuer } from "./network-auth";

export interface WebhookRow {
  id: string;
  workspace_id: string;
  drive_id: string;
  name: string;
  url: string;
  path_glob: string;
  events_json: string;
  secret: string;
  enabled: number;
  last_status: number | null;
  last_error: string | null;
  last_fired_at: string | null;
  created_by: string;
  created_at: string;
}

export function validateWebhookUrl(raw: string): string | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  return validateHttpsIssuer(cleaned);
}

export async function signWebhookPayload(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

export async function deliverWebhook(
  db: D1Database,
  hook: WebhookRow,
  eventType: string,
  payload: Record<string, unknown>
): Promise<{ ok: boolean; status: number | null; error: string | null }> {
  const deliveryId = crypto.randomUUID();
  const body = JSON.stringify({
    delivery_id: deliveryId,
    event: eventType,
    timestamp: new Date().toISOString(),
    ...payload,
  });
  const signature = await signWebhookPayload(hook.secret, body);
  const now = new Date().toISOString();

  try {
    const res = await fetch(hook.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "OpenDrive-Webhooks/1.0",
        "X-OpenDrive-Event": eventType,
        "X-OpenDrive-Delivery": deliveryId,
        "X-OpenDrive-Signature": signature,
      },
      body,
    });
    const ok = res.status >= 200 && res.status < 300;
    const errText = ok ? null : `HTTP ${res.status}`;
    await db
      .prepare("UPDATE drive_webhooks SET last_status = ?, last_error = ?, last_fired_at = ? WHERE id = ?")
      .bind(res.status, errText, now, hook.id)
      .run();
    return { ok, status: res.status, error: errText };
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err);
    await db
      .prepare("UPDATE drive_webhooks SET last_status = NULL, last_error = ?, last_fired_at = ? WHERE id = ?")
      .bind(errText.slice(0, 300), now, hook.id)
      .run();
    return { ok: false, status: null, error: errText };
  }
}

/**
 * Finds all enabled webhooks on `driveId` whose event list and path glob match,
 * and delivers signed JSON POST payloads (meant to be called via `ctx.waitUntil`).
 */
export async function dispatchMatchingWebhooks(
  db: D1Database,
  driveId: string,
  eventType: string,
  path: string,
  payload: Record<string, unknown>
): Promise<void> {
  const rows = await db
    .prepare("SELECT * FROM drive_webhooks WHERE drive_id = ? AND enabled = 1")
    .bind(driveId)
    .all<WebhookRow>();

  if (rows.results.length === 0) return;

  await Promise.all(
    rows.results.map(async (hook) => {
      let events: string[] = [];
      try {
        events = JSON.parse(hook.events_json) as string[];
      } catch {
        events = [];
      }
      if (!events.includes("*") && !events.includes(eventType)) return;

      try {
        const matcher = compileGlob(hook.path_glob || "**/*");
        if (!matcher(path)) return;
      } catch {
        return;
      }

      await deliverWebhook(db, hook, eventType, {
        drive_id: driveId,
        path,
        ...payload,
      });
    })
  );
}
