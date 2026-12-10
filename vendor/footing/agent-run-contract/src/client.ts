import { AgentRunError } from "./errors.ts";
import type { AgentRun, AgentRunRequest, AgentSummary, RunLimitsRequest, RunPersona } from "./schemas.ts";
import { isTerminal } from "./schemas.ts";

/** The time source of the contract's helpers; `@footing/ports`' `Clock` fits it. */
export interface Clock {
  now(): Date;
}

export type Sleep = (ms: number) => Promise<void>;

export interface RunAnswer {
  run: AgentRun;
  /** From `Retry-After` while the run is not terminal. */
  retryAfterMs?: number;
}

export interface ArtifactBytes {
  bytes: Uint8Array;
  mediaType: string;
  /** Hex SHA-256 of `bytes`; the client checks it against the host's `Digest`. */
  sha256: string;
}

/**
 * The port for a host of the Agent Run API (docs/specs/agent-tasks.md#port): Agent Plane's typed runs. Adapters:
 * `agent-run-http` (any host over HTTP) and `agent-run-fake` (tests). Every refusal is an `AgentRunError` with a
 * contract code.
 */
export interface AgentRunClient {
  /** `GET /v1/agents`: the agents the caller may run, each persona with its `kind`. */
  agents(): Promise<AgentSummary[]>;
  /** `GET /v1/agents/{id}/personas/{persona}`: a run persona with its input and output schemas. */
  persona(agent: string, persona: string): Promise<RunPersona>;
  /** `POST /v1/runs`. A repeat with the same key and body returns the same run. */
  submit(req: AgentRunRequest, opts: { idempotencyKey: string }): Promise<RunAnswer>;
  /** `GET /v1/runs/{id}`; `waitSeconds` (0–25) asks for a long poll. */
  get(runId: string, opts?: { waitSeconds?: number }): Promise<RunAnswer>;
  /** `GET /v1/runs/{id}/artifacts/{name}`: always `not_found` on Agent Plane today (Sand S6). */
  artifact(runId: string, name: string): Promise<ArtifactBytes>;
  /** `POST /v1/runs/{id}/cancel`; idempotent. A run that ended stays as it ended. */
  cancel(runId: string): Promise<AgentRun>;
}

export interface PollOptions {
  clock: Clock;
  sleep: Sleep;
  /**
   * Give up locally after this long (spec: `limits.timeoutSeconds` + 120 s). With `deadlineMarginMs`, a run that
   * states its `deadlineAt` is given up at `deadlineAt` + the margin instead.
   */
  timeoutMs: number;
  /** The caller's stale rule: no terminal status by the run's `deadlineAt` + this margin (platform ADR 0013: 10 min). */
  deadlineMarginMs?: number;
  /** Backoff without `Retry-After`: start, factor, cap (spec: 2 s, ×1.5, 30 s). */
  initialMs?: number;
  factor?: number;
  maxMs?: number;
  /** Long poll on each `get` (0–25 s). Footing's server polls with `Retry-After` only (0). */
  waitSeconds?: number;
  /**
   * At the local deadline: cancel the run and answer it `timed_out` (default), or leave it running and answer the
   * last state seen (not terminal). A caller that marks a run stale (a run can resume) leaves it.
   */
  cancelAtDeadline?: boolean;
  /**
   * Webhooks: instead of sleeping until the next poll, wait at most `ms` for a sign that the run changed (a verified
   * webhook), and return early when one comes. Polls then come at `wakeFallbackMs` (a lost webhook costs that much).
   */
  wake?: (run: AgentRun, ms: number) => Promise<void>;
  /** With `wake`: the longest wait between two polls (default 5 minutes). */
  wakeFallbackMs?: number;
}

export const DEFAULT_TIMEOUT_SECONDS = 900;
export const LOCAL_GRACE_MS = 120_000;
/** The caller's stale margin after a run's deadline (platform ADR 0013, "Run states"). */
export const STALE_MARGIN_MS = 10 * 60_000;
export const DEFAULT_WAKE_FALLBACK_MS = 5 * 60_000;

/** When a client gives up on a run with these limits (the polling rules of the spec). */
export function localTimeoutMs(limits: RunLimitsRequest | undefined): number {
  return (limits?.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000 + LOCAL_GRACE_MS;
}

/**
 * Polls a run until it is terminal, by the spec's rules: respect `Retry-After`; without it back off from 2 s by
 * ×1.5 to 30 s; `queued`, `running` and `resuming` are active. At the local deadline (see `timeoutMs` and
 * `deadlineMarginMs`) cancel and answer a `timed_out` run with error `timeout`, or, with `cancelAtDeadline: false`,
 * answer the last state seen (not terminal). Errors of `get` propagate (the caller decides whether to poll again).
 */
export async function waitForRun(client: AgentRunClient, runId: string, opts: PollOptions): Promise<AgentRun> {
  const initial = opts.initialMs ?? 2000;
  const factor = opts.factor ?? 1.5;
  const max = opts.maxMs ?? 30_000;
  const fallback = opts.wakeFallbackMs ?? DEFAULT_WAKE_FALLBACK_MS;
  const started = opts.clock.now().getTime();
  let backoff = initial;
  for (;;) {
    const { run, retryAfterMs } = await client.get(
      runId,
      opts.waitSeconds !== undefined ? { waitSeconds: opts.waitSeconds } : undefined,
    );
    if (isTerminal(run.status)) return run;
    const now = opts.clock.now().getTime();
    const deadline = localDeadline(run, started, opts);
    if (now >= deadline) {
      if (opts.cancelAtDeadline === false) return run;
      await client.cancel(runId).catch(() => undefined);
      return {
        ...run,
        status: "timed_out",
        finishedAt: new Date(now).toISOString(),
        error: { code: "timeout", message: `no terminal status by the local deadline; cancelled by the client` },
      };
    }
    const left = deadline - now;
    if (opts.wake) {
      await opts.wake(run, Math.max(0, Math.min(fallback, left)));
      continue;
    }
    let delay: number;
    if (retryAfterMs !== undefined) delay = retryAfterMs;
    else {
      delay = backoff;
      backoff = Math.min(max, backoff * factor);
    }
    await opts.sleep(Math.max(0, Math.min(delay, left)));
  }
}

/** The local deadline: the run's `deadlineAt` + the margin when both are known, else the start + `timeoutMs`. */
export function localDeadline(run: Pick<AgentRun, "deadlineAt">, startedMs: number, opts: PollOptions): number {
  const deadlineAt = Date.parse(run.deadlineAt);
  if (opts.deadlineMarginMs !== undefined && Number.isFinite(deadlineAt)) return deadlineAt + opts.deadlineMarginMs;
  return startedMs + opts.timeoutMs;
}

/** Throws when an idempotency key is empty or too long (the HTTP header has to carry it). */
export function checkIdempotencyKey(key: string): void {
  if (!/^[\x21-\x7e]{1,255}$/.test(key)) {
    throw new AgentRunError("invalid_request", "Idempotency-Key must be 1–255 visible ASCII characters");
  }
}
