/**
 * Webhooks of runs (platform ADR 0013 amendment 7; docs/runs.md, "Webhooks"). Polling stays the base; a caller can
 * also give `callback.url`, on a host that is registered for it (no SSRF). Each change of a run's status is one
 * delivery. The body is thin: `{ id, status, updatedAt }`. The caller reads the run with its own token, and drops a
 * repeat by `webhook-id`.
 *
 * Each try carries an app-only Entra token of Agent Plane's managed identity for the audience registered for the
 * caller (`Authorization: Bearer`), so a receiver behind Easy Auth takes it with no open path (owner decision
 * 2026-12-09). A Standard Webhooks signature (`webhook-signature`) is added when the caller also has a secret.
 */
import { createHash, createHmac } from "node:crypto";
import type { RunRecord, RunStore, WebhookDelivery } from "./store.ts";

/** The time to wait before each retry (Standard Webhooks' schedule): 8 tries in about 27.6 hours. */
export const RETRY_SECONDS = [5, 5 * 60, 30 * 60, 2 * 3600, 5 * 3600, 10 * 3600, 10 * 3600] as const;
export const MAX_ATTEMPTS = RETRY_SECONDS.length + 1;
/** A caller's answer must come in this time. */
export const DELIVERY_TIMEOUT_MS = 10_000;
/** A cached token is renewed this long before it ends. */
export const TOKEN_RENEW_MS = 5 * 60_000;

export interface WebhookCaller {
  /** The hosts that the caller may name in `callback.url` (`https`, port 443). */
  hosts: string[];
  /** The Entra audience of the receiver (`api://<app ID>`): each try carries a token for `<audience>/.default`. */
  audience: string;
  /** The signing secret (`whsec_` and base64, Standard Webhooks): a second check, when it is set. */
  secret?: string;
}

/** Gives an app-only access token for the audience. It may throw; the message must not hold a token. */
export type WebhookTokenSource = (audience: string) => Promise<string>;

/** One token of a credential (the shape of `@azure/identity`'s `getToken`). */
export type GetAccessToken = (scope: string) => Promise<{ token: string; expiresOnTimestamp: number } | null>;

export interface WebhookOptions {
  store: RunStore;
  /** By caller principal (`service:<app ID>` or `user:<object ID>`). */
  callers: ReadonlyMap<string, WebhookCaller>;
  /** The token of each try (`managedIdentityTokens` in a deployment). */
  token: WebhookTokenSource;
  now: () => Date;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** A line for the log (no token in it). Default: console.error. */
  log?: (line: string) => void;
}

/** The scope of an audience: `<audience>/.default`. */
export function audienceScope(audience: string): string {
  return `${audience.replace(/\/+$/, "")}/.default`;
}

/** Cache the token of each audience until `TOKEN_RENEW_MS` before it ends. */
export function cachedTokens(get: GetAccessToken, now: () => number): WebhookTokenSource {
  const cache = new Map<string, { token: string; until: number }>();
  return async (audience) => {
    const found = cache.get(audience);
    if (found && now() < found.until) return found.token;
    const got = await get(audienceScope(audience));
    if (!got?.token) throw new Error(`no token for the audience "${audience}"`);
    cache.set(audience, { token: got.token, until: got.expiresOnTimestamp - TOKEN_RENEW_MS });
    return got.token;
  };
}

/**
 * The tokens of Agent Plane's managed identity (`IDENTITY_ENDPOINT` in Container Apps, else IMDS), through
 * `@azure/identity`. `clientId`: a user-assigned identity (`AZURE_CLIENT_ID`). The credential is made at the first try.
 */
export function managedIdentityTokens(clientId?: string, now: () => number = Date.now): WebhookTokenSource {
  let credential: Promise<{ getToken: (scope: string) => Promise<{ token: string; expiresOnTimestamp: number } | null> }> | null = null;
  return cachedTokens(async (scope) => {
    credential ??= import("@azure/identity").then(({ ManagedIdentityCredential }) => (clientId ? new ManagedIdentityCredential({ clientId }) : new ManagedIdentityCredential()));
    return (await credential).getToken(scope);
  }, now);
}

/** Is this URL allowed as the caller's callback? Returns the problem, or null. */
export function callbackProblem(raw: string, caller: string, callers: ReadonlyMap<string, WebhookCaller>): string | null {
  const entry = callers.get(caller);
  if (!entry) return "this caller has no registered callback hosts: poll the run, or ask the owner to register a host";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "callback.url is not a URL";
  }
  if (url.protocol !== "https:") return "callback.url must be https";
  if (url.username || url.password) return "callback.url must have no user or password";
  if (url.port && url.port !== "443") return "callback.url must use the port 443";
  if (url.hash) return "callback.url must have no fragment";
  if (!entry.hosts.includes(url.hostname.toLowerCase())) return `the host "${url.hostname}" is not registered for this caller`;
  return null;
}

/** The secret's key: the base64 after `whsec_`. */
function secretKey(secret: string): Buffer {
  return Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
}

/** `v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">` (Standard Webhooks). */
export function sign(secret: string, id: string, timestamp: number, body: string): string {
  return `v1,${createHmac("sha256", secretKey(secret)).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

/** Check a signature, as a caller does (for tests and docs). */
export function verify(secret: string, headers: Headers, body: string): boolean {
  const id = headers.get("webhook-id") ?? "";
  const timestamp = Number(headers.get("webhook-timestamp"));
  return (headers.get("webhook-signature") ?? "").split(" ").includes(sign(secret, id, timestamp, body));
}

/** A secret is `whsec_` and base64 of at least 24 bytes. */
export function secretProblem(secret: string): string | null {
  if (!secret.startsWith("whsec_")) return 'a webhook secret starts with "whsec_"';
  if (secretKey(secret).length < 24) return "a webhook secret has at least 24 bytes (base64 after whsec_)";
  return null;
}

export class Webhooks {
  private readonly fetch: NonNullable<WebhookOptions["fetch"]>;
  private delivering: Promise<void> | null = null;

  private readonly log: (line: string) => void;

  constructor(private readonly options: WebhookOptions) {
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.log = options.log ?? ((line) => console.error(line));
  }

  /** Queue a delivery for a change of the run's status. */
  changed(run: RunRecord) {
    if (!run.callbackUrl) return;
    const body = JSON.stringify({ id: run.id, status: run.status, updatedAt: run.updatedAt });
    const digest = createHash("sha256").update(`${run.id}\n${run.status}\n${run.updatedAt}`).digest("hex");
    this.options.store.addWebhook({
      // One delivery for each change (the same change queued twice is one delivery).
      id: `msg_${digest.slice(0, 32)}`,
      runId: run.id,
      caller: run.caller,
      url: run.callbackUrl,
      body,
      attempts: 0,
      nextAt: this.options.now().toISOString(),
      deliveredAt: null,
      failedAt: null,
      lastError: null,
      createdAt: this.options.now().toISOString(),
    });
  }

  /** Send the deliveries that are due. One pass at a time. */
  deliverDue(): Promise<void> {
    if (!this.delivering) {
      this.delivering = this.pass().finally(() => {
        this.delivering = null;
      });
    }
    return this.delivering;
  }

  private async pass() {
    for (const delivery of this.options.store.dueWebhooks(this.options.now().toISOString())) await this.deliver(delivery);
  }

  private async deliver(delivery: WebhookDelivery) {
    const now = this.options.now();
    const attempts = delivery.attempts + 1;
    const caller = this.options.callers.get(delivery.caller);
    let problem: string | null = null;
    if (!caller) problem = "the caller has no webhook setting now";
    else {
      // Check again: the registered hosts can change after the run was made.
      const refused = callbackProblem(delivery.url, delivery.caller, this.options.callers);
      if (refused) problem = refused;
    }
    // The token only after the host check: a token never goes to a host that is not registered for the caller.
    let token: string | null = null;
    if (!problem) {
      try {
        token = await this.options.token(caller!.audience);
      } catch (cause) {
        problem = `no token for the audience "${caller!.audience}": ${tokenError(cause)}`;
        this.log(`agentplane: webhook ${delivery.id} of run ${delivery.runId}: ${problem}`);
      }
    }
    if (!problem && token) {
      const timestamp = Math.floor(now.getTime() / 1000);
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "agentplane-webhooks",
        "webhook-id": delivery.id,
        "webhook-timestamp": String(timestamp),
      };
      if (caller!.secret) headers["webhook-signature"] = sign(caller!.secret, delivery.id, timestamp, delivery.body);
      try {
        // No redirect is followed (a 3xx is a failed try): the token goes to the registered URL only.
        const response = await this.fetch(delivery.url, {
          method: "POST",
          redirect: "manual",
          headers,
          body: delivery.body,
          signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
        });
        if (response.status >= 200 && response.status < 300) {
          this.options.store.updateWebhook(delivery.id, { attempts, nextAt: delivery.nextAt, deliveredAt: now.toISOString() });
          return;
        }
        problem = `the callback answered ${response.status}`;
      } catch (cause) {
        problem = `the callback failed: ${cause instanceof Error ? cause.message : String(cause)}`;
      }
    }
    if (attempts >= MAX_ATTEMPTS) {
      this.options.store.updateWebhook(delivery.id, { attempts, nextAt: delivery.nextAt, failedAt: now.toISOString(), lastError: problem });
      return;
    }
    const next = new Date(now.getTime() + RETRY_SECONDS[attempts - 1]! * 1000).toISOString();
    this.options.store.updateWebhook(delivery.id, { attempts, nextAt: next, lastError: problem });
  }
}

/** The message of a token failure, short, with anything that looks like a JWT taken out. */
function tokenError(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  return text.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[token]").slice(0, 300);
}

/** An audience: `api://...` or `https://...`, with no `/.default` (that is added). Returns the problem, or null. */
export function audienceProblem(audience: unknown): string | null {
  if (typeof audience !== "string" || !/^(api|https):\/\/[^\s/]+(\/[^\s]*)?$/i.test(audience)) return "needs audience (api://<app ID> of the receiver)";
  if (/\/\.default\/*$/i.test(audience)) return 'audience is the app ID URI, without "/.default"';
  return null;
}

/**
 * `AGENTPLANE_WEBHOOKS`: JSON `[{ "caller": "service:<app ID>", "hosts": ["hooks.example.com"],
 * "audience": "api://<receiver app ID>", "secretEnv": "NAME" }]`. `audience` is required: each try carries a token of
 * Agent Plane's managed identity for it. `secretEnv` is optional: the secret is in that environment variable (a Key
 * Vault reference in Azure), never in this JSON, and adds a Standard Webhooks signature.
 */
export function parseWebhookCallers(raw: string, env: Record<string, string | undefined>): Map<string, WebhookCaller> | string {
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return "AGENTPLANE_WEBHOOKS is not JSON";
  }
  if (!Array.isArray(list)) return "AGENTPLANE_WEBHOOKS must be a JSON list";
  const callers = new Map<string, WebhookCaller>();
  for (const entry of list as Record<string, unknown>[]) {
    const caller = entry?.caller;
    const hosts = entry?.hosts;
    const audience = entry?.audience;
    const secretEnv = entry?.secretEnv;
    if (typeof caller !== "string" || !/^service:[0-9a-f-]{36}$/i.test(caller)) return "AGENTPLANE_WEBHOOKS: caller must be service:<app ID>";
    if (!Array.isArray(hosts) || hosts.length === 0 || !hosts.every((host) => typeof host === "string" && /^[a-z0-9.-]+$/i.test(host))) {
      return `AGENTPLANE_WEBHOOKS: ${caller} needs hosts (a list of host names)`;
    }
    const badAudience = audienceProblem(audience);
    if (badAudience) return `AGENTPLANE_WEBHOOKS: ${caller} ${badAudience}`;
    const setting: WebhookCaller = { hosts: hosts.map((host: string) => host.toLowerCase()), audience: (audience as string).replace(/\/+$/, "") };
    if (secretEnv !== undefined) {
      if (typeof secretEnv !== "string" || !secretEnv) return `AGENTPLANE_WEBHOOKS: ${caller}: secretEnv must name a variable`;
      const secret = env[secretEnv] ?? "";
      const problem = secretProblem(secret);
      if (problem) return `AGENTPLANE_WEBHOOKS: ${caller}: the variable ${secretEnv}: ${problem}`;
      setting.secret = secret;
    }
    callers.set(caller.toLowerCase(), setting);
  }
  return callers;
}
