import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { RunStatus } from "./schemas.ts";

// Run webhooks (platform ADR 0013 amendment 7; Agent Plane `docs/runs.md`, "Webhooks"): Standard Webhooks
// (https://www.standardwebhooks.com/). Polling is the base; a webhook only says "read the run now". The body is thin,
// `{ id, status, updatedAt }`: the caller verifies the signature, drops a repeat by `webhook-id` (the same on each
// retry), then reads the run with its own token.

/** The webhook body: no outputs. */
export const RunWebhook = z.looseObject({ id: z.string().min(1), status: RunStatus, updatedAt: z.string().min(1) });
export type RunWebhook = z.infer<typeof RunWebhook>;

/** A timestamp further than this from the receiver's clock is refused (replay). */
export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

/** The key of a secret: the base64 after `whsec_`. */
function secretKey(secret: string): Buffer {
  return Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
}

/** A secret is `whsec_` and base64 of at least 24 bytes (what Agent Plane takes). Returns the problem, or null. */
export function webhookSecretProblem(secret: string): string | null {
  if (!secret.startsWith("whsec_")) return 'a webhook secret starts with "whsec_"';
  if (secretKey(secret).length < 24) return "a webhook secret has at least 24 bytes (base64 after whsec_)";
  return null;
}

/** `v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">`. */
export function signWebhook(secret: string, id: string, timestamp: number, body: string): string {
  return `v1,${createHmac("sha256", secretKey(secret)).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

/** The headers of a signed delivery (for a host, a fake and tests). */
export function webhookHeaders(secret: string, id: string, timestamp: number, body: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": signWebhook(secret, id, timestamp, body),
  };
}

export type WebhookCheck =
  | { ok: true; webhookId: string; payload: RunWebhook }
  | { ok: false; reason: "missing_headers" | "bad_timestamp" | "bad_signature" | "bad_body"; message: string };

function sameSignature(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Checks a delivery: the three headers, a timestamp within 5 minutes of `now`, a `v1` signature of the raw body
 * (any one of the space-separated signatures; a key rotation sends two), then the body's shape.
 */
export function verifyWebhook(
  secret: string,
  headers: { get(name: string): string | null },
  body: string,
  now: Date,
): WebhookCheck {
  const id = headers.get("webhook-id");
  const ts = headers.get("webhook-timestamp");
  const sig = headers.get("webhook-signature");
  if (!id || !ts || !sig) {
    return { ok: false, reason: "missing_headers", message: "webhook-id, webhook-timestamp and webhook-signature" };
  }
  const timestamp = Number(ts);
  if (!/^\d{1,12}$/.test(ts) || Math.abs(now.getTime() / 1000 - timestamp) > WEBHOOK_TOLERANCE_SECONDS) {
    return { ok: false, reason: "bad_timestamp", message: "the timestamp is more than 5 minutes off" };
  }
  const expected = signWebhook(secret, id, timestamp, body);
  if (!sig.split(" ").some((s) => sameSignature(s, expected))) {
    return { ok: false, reason: "bad_signature", message: "no signature matches" };
  }
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return { ok: false, reason: "bad_body", message: "the body is not JSON" };
  }
  const payload = RunWebhook.safeParse(data);
  if (!payload.success) return { ok: false, reason: "bad_body", message: "the body is not { id, status, updatedAt }" };
  return { ok: true, webhookId: id, payload: payload.data };
}
