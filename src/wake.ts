/**
 * Wake-up and keepalive of the products that Agent Plane needs: Sand's control plane and Switchboard. Both scale to
 * zero (Azure Container Apps, HTTP scaling on the ingress, 300 s cooldown); a cold Switchboard needs about 26 s, and
 * omp in a new session waits only 30 s for its MCP servers.
 *
 * - Start: when the process starts, one round of pings at once. A cold start of Agent Plane (it scales to zero too)
 *   means that a person just opened it.
 * - Wake: the first activity after a quiet time (no round in the last `intervalMs`) sends a round at once.
 * - Keepalive: every `intervalMs`, a round if the last activity is at most `idleMs` old, or a turn runs. Else nothing,
 *   and the products scale to zero after their cooldown.
 *
 * Activity is an authenticated request of a person (api.ts `onActivity`). A round is one `GET <url>/healthz` to each
 * configured target: no auth, no body. Only the configured URLs are pinged. A ping does not count as activity.
 */

export interface WakeTarget {
  /** A short name for the log, for example "sand". */
  name: string;
  /** The service's base URL; the ping is `GET <url>/healthz`. */
  url: string;
}

export interface WakeOptions {
  targets: WakeTarget[];
  /** The keepalive period, and the quiet time after which an activity sends a round at once. Default 240 s. */
  intervalMs?: number;
  /** How long after the last activity the keepalive goes on. Default 600 s. */
  idleMs?: number;
  /** The most time a ping waits. Default 60 s: a cold Switchboard answers after about 26 s. */
  timeoutMs?: number;
  /** True while an agent turn runs; it counts as activity at each keepalive. */
  turnActive?: () => boolean | Promise<boolean>;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  log?: (line: string) => void;
}

export type WakeReason = "start" | "activity" | "keepalive";

export interface PingResult {
  name: string;
  status: number | null;
  ms: number;
  error: string | null;
}

/** The pings of Agent Plane to Sand and Switchboard. `start()` starts the keepalive timer. */
export class Waker {
  readonly intervalMs: number;
  readonly idleMs: number;
  readonly timeoutMs: number;
  private readonly targets: WakeTarget[];
  private readonly fetch: NonNullable<WakeOptions["fetch"]>;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly turnActive: () => boolean | Promise<boolean>;
  private lastActivity: number | null = null;
  private lastRound: number | null = null;
  private inFlight: Promise<PingResult[]> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: WakeOptions) {
    this.targets = options.targets.map((target) => ({ name: target.name, url: `${target.url.replace(/\/+$/, "")}/healthz` }));
    this.intervalMs = options.intervalMs ?? 240_000;
    this.idleMs = options.idleMs ?? 600_000;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.turnActive = options.turnActive ?? (() => false);
    this.fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.error(line));
  }

  /** A person's request. After a quiet time, a round at once (not awaited). */
  activity(): void {
    const now = this.now();
    this.lastActivity = now;
    if (this.lastRound === null || now - this.lastRound >= this.intervalMs) void this.round("activity");
  }

  /** The end of the round in flight, if there is one (a test waits on this, not on a timer). */
  async settled(): Promise<void> {
    await this.inFlight;
  }

  /** The keepalive: a round if there was activity in the idle window, or a turn runs. */
  async tick(): Promise<PingResult[] | null> {
    const now = this.now();
    let turn = false;
    try {
      turn = await this.turnActive();
    } catch {
      // The store is not readable: no turn.
    }
    if (turn) this.lastActivity = now;
    if (this.lastActivity === null || now - this.lastActivity > this.idleMs) return null;
    return this.round("keepalive");
  }

  /** One ping to each target. A round in flight is not sent again. */
  round(reason: WakeReason): Promise<PingResult[]> {
    if (this.inFlight) return this.inFlight;
    this.lastRound = this.now();
    const run = Promise.all(this.targets.map((target) => this.ping(target))).then((results) => {
      this.log(`agentplane: wake (${reason}): ${results.map(describe).join(", ")}`);
      return results;
    });
    this.inFlight = run.finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async ping(target: WakeTarget): Promise<PingResult> {
    const started = this.now();
    try {
      const response = await this.fetch(target.url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(this.timeoutMs) });
      await response.body?.cancel().catch(() => undefined);
      return { name: target.name, status: response.status, ms: this.now() - started, error: null };
    } catch (cause) {
      const error = cause instanceof Error ? (cause.name === "TimeoutError" ? "timeout" : cause.message) : String(cause);
      return { name: target.name, status: null, ms: this.now() - started, error: error.slice(0, 200) };
    }
  }

  /** The start round, and the keepalive timer. The timer does not keep the process up. */
  start(): void {
    void this.round("start");
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function describe(result: PingResult): string {
  return `${result.name} ${result.status ?? result.error} in ${result.ms} ms`;
}

/** The settings of the pings (README): null when there is nothing to ping or `AGENTPLANE_WAKE=off`. */
export function wakeSettings(env: Record<string, string | undefined>): { targets: WakeTarget[]; intervalMs: number; idleMs: number; timeoutMs: number; turnMs: number } | string | null {
  if ((env.AGENTPLANE_WAKE ?? "on").toLowerCase() === "off") return null;
  const targets: WakeTarget[] = [];
  if (env.AGENTPLANE_SAND_URL && env.AGENTPLANE_FAKE_SAND !== "1") targets.push({ name: "sand", url: env.AGENTPLANE_SAND_URL });
  if (env.AGENTPLANE_SWITCHBOARD_URL) targets.push({ name: "switchboard", url: env.AGENTPLANE_SWITCHBOARD_URL });
  for (const target of targets) {
    let url: URL;
    try {
      url = new URL(target.url);
    } catch {
      return `the URL of ${target.name} is not valid: ${target.url}`;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return `the URL of ${target.name} must be http or https`;
  }
  if (targets.length === 0) return null;
  const seconds = (name: string, fallback: number): number | string => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback * 1000;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) return `${name} must be a number of seconds, more than 0`;
    return value * 1000;
  };
  const intervalMs = seconds("AGENTPLANE_WAKE_INTERVAL_SECONDS", 240);
  const idleMs = seconds("AGENTPLANE_WAKE_IDLE_SECONDS", 600);
  const timeoutMs = seconds("AGENTPLANE_WAKE_TIMEOUT_SECONDS", 60);
  const turnMs = seconds("AGENTPLANE_WAKE_TURN_SECONDS", 1800);
  for (const value of [intervalMs, idleMs, timeoutMs, turnMs]) if (typeof value === "string") return value;
  return { targets, intervalMs: intervalMs as number, idleMs: idleMs as number, timeoutMs: timeoutMs as number, turnMs: turnMs as number };
}
