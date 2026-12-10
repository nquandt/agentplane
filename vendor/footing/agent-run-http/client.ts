import { createHash } from "node:crypto";
import {
  AgentList,
  AgentRun,
  type AgentRunClient,
  AgentRunError,
  type Clock,
  checkIdempotencyKey,
  type ErrorCode,
  isErrorCode,
  ProblemSchema,
  type RunAnswer,
  RunPersona,
} from "../agent-run-contract/src/index.ts";

// AgentRunClient over HTTP (docs/specs/agent-tasks.md#port): any host of the Agent Run API. Agent Plane's
// `/v1/runs` with an Entra token of `footing-id` for Agent Plane's audience (build plan F3.1), or a local host.

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type AgentRunAuth =
  /** No Authorization header (a local host; Agent Plane's dev sign-in uses `headers` instead). */
  | { type: "none" }
  /** A static key sent as a bearer token. */
  | { type: "api-key"; key: string }
  /** A token from the caller, asked for on each call (it caches). */
  | { type: "bearer"; token: () => Promise<string> };

export interface HttpAgentRunOptions {
  /** e.g. `https://agentplane.example.com` (the `/v1/...` paths are added). */
  baseUrl: string;
  auth: AgentRunAuth;
  fetch?: FetchLike;
  /** Extra headers on every call (e.g. Agent Plane's dev headers `x-agentplane-principal`). */
  headers?: Record<string, string>;
  /** For `Retry-After` given as an HTTP date. */
  clock?: Clock;
}

const STATUS_CODES: Record<number, ErrorCode> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  405: "method_not_allowed",
  409: "idempotency_conflict",
  503: "unavailable",
};

export function httpAgentRunClient(opts: HttpAgentRunOptions): AgentRunClient {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
  const now = () => (opts.clock ?? { now: () => new Date() }).now().getTime();

  async function headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const h: Record<string, string> = {
      accept: "application/json, application/problem+json",
      ...opts.headers,
      ...extra,
    };
    if (opts.auth.type === "api-key") h.authorization = `Bearer ${opts.auth.key}`;
    else if (opts.auth.type === "bearer") h.authorization = `Bearer ${await opts.auth.token()}`;
    return h;
  }

  async function call(method: string, path: string, init: { body?: string; headers?: Record<string, string> } = {}) {
    const url = `${base}${path}`;
    let res: Response;
    try {
      res = await doFetch(url, {
        method,
        headers: await headers(init.headers),
        ...(init.body ? { body: init.body } : {}),
      });
    } catch (err) {
      if (err instanceof AgentRunError) throw err;
      throw new AgentRunError("internal", `no answer from ${method} ${url}: ${(err as Error).message}`, 0);
    }
    if (res.ok) return res;
    throw await toError(res, `${method} ${path}`);
  }

  function retryAfterMs(res: Response): number | undefined {
    const ra = res.headers.get("retry-after");
    if (!ra) return undefined;
    const s = Number(ra);
    if (Number.isFinite(s) && s >= 0) return s * 1000;
    const d = Date.parse(ra);
    return Number.isNaN(d) ? undefined : Math.max(0, d - now());
  }

  async function runAnswer(res: Response, what: string): Promise<RunAnswer> {
    const parsed = AgentRun.safeParse(await res.json().catch(() => null));
    if (!parsed.success) {
      throw new AgentRunError(
        "internal",
        `${what}: the host's run does not match the contract: ${parsed.error.message}`,
        res.status,
      );
    }
    const ra = retryAfterMs(res);
    return ra === undefined ? { run: parsed.data } : { run: parsed.data, retryAfterMs: ra };
  }

  const runPath = (id: string) => `/v1/runs/${encodeURIComponent(id)}`;

  return {
    async agents() {
      const res = await call("GET", "/v1/agents");
      const parsed = AgentList.safeParse(await res.json().catch(() => null));
      if (!parsed.success)
        throw new AgentRunError("internal", `GET /v1/agents: not an agent list: ${parsed.error.message}`);
      return parsed.data.agents;
    },
    async persona(agent, persona) {
      const path = `/v1/agents/${encodeURIComponent(agent)}/personas/${encodeURIComponent(persona)}`;
      const res = await call("GET", path);
      const parsed = RunPersona.safeParse(await res.json().catch(() => null));
      if (!parsed.success) {
        throw new AgentRunError("internal", `GET ${path}: not a run persona: ${parsed.error.message}`, res.status);
      }
      return parsed.data;
    },
    async submit(req, { idempotencyKey }) {
      checkIdempotencyKey(idempotencyKey);
      const res = await call("POST", "/v1/runs", {
        body: JSON.stringify(req),
        headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
      });
      return runAnswer(res, "POST /v1/runs");
    },
    async get(runId, o) {
      const q = o?.waitSeconds !== undefined ? `?wait=${Math.max(0, Math.min(25, Math.floor(o.waitSeconds)))}` : "";
      const res = await call("GET", `${runPath(runId)}${q}`);
      return runAnswer(res, `GET /v1/runs/${runId}`);
    },
    async artifact(runId, name) {
      const res = await call("GET", `${runPath(runId)}/artifacts/${encodeURIComponent(name)}`, {
        headers: { accept: "*/*" },
      });
      const bytes = new Uint8Array(await res.arrayBuffer());
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const digest = res.headers.get("digest");
      const m = digest?.match(/sha-256=([A-Za-z0-9+/=]+)/i);
      if (m?.[1] && Buffer.from(m[1], "base64").toString("hex") !== sha256) {
        throw new AgentRunError("internal", `artifact ${name} of ${runId}: the bytes do not match the Digest header`);
      }
      return { bytes, mediaType: res.headers.get("content-type") ?? "application/octet-stream", sha256 };
    },
    async cancel(runId) {
      const res = await call("POST", `${runPath(runId)}/cancel`);
      return (await runAnswer(res, `POST /v1/runs/${runId}/cancel`)).run;
    },
  };
}

/** A problem+json answer (or any failed answer) as an AgentRunError with a contract code. */
async function toError(res: Response, what: string): Promise<AgentRunError> {
  const text = await res.text().catch(() => "");
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON: the status decides
  }
  const p = ProblemSchema.safeParse(body);
  const problem = p.success ? p.data : {};
  // Agent Plane's conversation API answers `{ error: { code, message } }`; accept that shape too.
  const nested = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const rawCode = problem.code ?? (typeof nested?.code === "string" ? nested.code : undefined);
  const message =
    problem.detail ??
    problem.title ??
    (typeof nested?.message === "string" ? nested.message : undefined) ??
    `HTTP ${res.status}`;
  const code: ErrorCode = isErrorCode(rawCode) ? rawCode : (STATUS_CODES[res.status] ?? "internal");
  const detail = rawCode && !isErrorCode(rawCode) ? `${message} (host code ${rawCode})` : message;
  return new AgentRunError(code, `${what}: ${detail}`, res.status, problem.errors ?? []);
}
