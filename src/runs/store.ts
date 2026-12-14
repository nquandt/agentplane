/**
 * The store of runs (docs/runs.md): one SQLite row for each run, with its input, its output and the references to
 * its Sand session. The transcript stays in Sand.
 */
import { Database } from "bun:sqlite";

export const RUN_STATUSES = ["queued", "running", "resuming", "succeeded", "failed", "cancelled", "timed_out"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const isTerminal = (status: RunStatus) => status === "succeeded" || status === "failed" || status === "cancelled" || status === "timed_out";

/**
 * The cleanup of a finished run's sandbox (docs/runs.md, "The end of a run"): `pending` until the delete is done,
 * `deleted` (also when Sand had it no more), `failed` (the sweep tries again, up to `MAX_CLEANUP_ATTEMPTS` tries),
 * `kept` (`AGENTPLANE_RUN_SANDBOX_CLEANUP=keep`). Null: not finished, no sandbox, or a run from before the cleanup.
 */
export type SandboxCleanup = "pending" | "deleted" | "failed" | "kept";

export interface RunError {
  code: string;
  message: string;
}

export interface RunRecord {
  id: string;
  agent: string;
  persona: string;
  /** The caller: `user:<object ID>`, `agent:<id>` or `service:<app ID>`. */
  caller: string;
  callerName: string | null;
  requestedBy: string | null;
  /**
   * The owner of a run that a person owns (`identity.mode: on-behalf-of`, R-7): `user:<object ID>`. Null: the agent
   * owns the run (`agent:<identity>`).
   */
  owner: string | null;
  /** The repositories of a person's run, as Sand's keys (S7 `policy.repositories`). Null for an agent's run. */
  repositories: string[] | null;
  correlationId: string | null;
  metadata: Record<string, string>;
  input: unknown;
  model: string | null;
  timeoutSeconds: number;
  maxTurns: number | null;
  idempotencyKey: string;
  /** SHA-256 of the canonical request: the same key with another request is a conflict. */
  requestHash: string;
  status: RunStatus;
  error: RunError | null;
  /** The final output (the outputs, when the run succeeded). */
  output: unknown;
  /** The text of the last assistant message (message mode). */
  text: string | null;
  /** Prompts sent after the first (hints). */
  followUps: number;
  /** The outputs that are set, each one valid (output tools, src/runs/tools.ts). Kept in every state. */
  outputs: Record<string, unknown> | null;
  /** The last problems of each field whose last set failed. */
  invalid: Record<string, string[]> | null;
  /** Hints after which no new valid field was set (the cap of the persona, `limits.hints`). */
  stuckHints: number;
  /** The number of valid fields when the last hint went out. */
  hintMark: number;
  /** The caller's webhook URL (a registered host), or null: the caller polls. */
  callbackUrl: string | null;
  /** Resumes so far (platform ADR 0013 amendment 8; at most 2, R-10). */
  resumes: number;
  /** The last Sand event cursor seen (the heartbeat), and when it last moved. */
  activitySeq: number;
  activityAt: string | null;
  identity: string;
  sessionId: string | null;
  sandboxId: string | null;
  /** The cleanup of the sandbox after the run's end, its tries so far and the error of the last failed try. */
  sandboxCleanup: SandboxCleanup | null;
  sandboxCleanupAttempts: number;
  sandboxCleanupError: string | null;
  promptId: string | null;
  cancelRequested: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  deadlineAt: string;
}

const JSON_FIELDS = new Set(["metadata", "input", "error", "output", "outputs", "invalid", "repositories"]);
const COLUMNS: Record<keyof RunRecord, string> = {
  id: "id",
  agent: "agent",
  persona: "persona",
  caller: "caller",
  callerName: "caller_name",
  requestedBy: "requested_by",
  owner: "owner",
  repositories: "repositories",
  correlationId: "correlation_id",
  metadata: "metadata",
  input: "input",
  model: "model",
  timeoutSeconds: "timeout_seconds",
  maxTurns: "max_turns",
  idempotencyKey: "idempotency_key",
  requestHash: "request_hash",
  status: "status",
  error: "error",
  output: "output",
  text: "text",
  followUps: "follow_ups",
  outputs: "outputs",
  invalid: "invalid",
  stuckHints: "stuck_hints",
  hintMark: "hint_mark",
  callbackUrl: "callback_url",
  resumes: "resumes",
  activitySeq: "activity_seq",
  activityAt: "activity_at",
  identity: "identity",
  sessionId: "session_id",
  sandboxId: "sandbox_id",
  sandboxCleanup: "sandbox_cleanup",
  sandboxCleanupAttempts: "sandbox_cleanup_attempts",
  sandboxCleanupError: "sandbox_cleanup_error",
  promptId: "prompt_id",
  cancelRequested: "cancel_requested",
  createdAt: "created_at",
  startedAt: "started_at",
  finishedAt: "finished_at",
  updatedAt: "updated_at",
  deadlineAt: "deadline_at",
};

function toRow(field: keyof RunRecord, value: unknown): string | number | null {
  if (JSON_FIELDS.has(field)) return value === undefined || value === null ? null : JSON.stringify(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  return (value ?? null) as string | number | null;
}

function fromRow(row: Record<string, unknown>): RunRecord {
  const out: Record<string, unknown> = {};
  for (const [field, column] of Object.entries(COLUMNS) as [keyof RunRecord, string][]) {
    const value = row[column];
    if (JSON_FIELDS.has(field)) out[field] = value === null || value === undefined ? (field === "metadata" ? {} : null) : JSON.parse(String(value));
    else if (field === "cancelRequested") out[field] = value === 1;
    else out[field] = value ?? null;
  }
  return out as unknown as RunRecord;
}

const ADDED_COLUMNS: [string, string][] = [
  ["outputs", "TEXT"],
  ["invalid", "TEXT"],
  ["stuck_hints", "INTEGER NOT NULL DEFAULT 0"],
  ["hint_mark", "INTEGER NOT NULL DEFAULT 0"],
  ["callback_url", "TEXT"],
  ["resumes", "INTEGER NOT NULL DEFAULT 0"],
  ["activity_seq", "INTEGER NOT NULL DEFAULT 0"],
  ["activity_at", "TEXT"],
  ["sandbox_cleanup", "TEXT"],
  ["sandbox_cleanup_attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["sandbox_cleanup_error", "TEXT"],
  ["owner", "TEXT"],
  ["repositories", "TEXT"],
];

/** A webhook delivery (Standard Webhooks): one for each change of a run's status. */
export interface WebhookDelivery {
  /** `webhook-id`: the same on each retry, so the caller can drop a repeat. */
  id: string;
  runId: string;
  caller: string;
  url: string;
  body: string;
  attempts: number;
  nextAt: string;
  deliveredAt: string | null;
  /** Set when the last try failed and no try is left. */
  failedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

const deliveryFromRow = (row: Record<string, unknown>): WebhookDelivery => ({
  id: String(row.id),
  runId: String(row.run_id),
  caller: String(row.caller),
  url: String(row.url),
  body: String(row.body),
  attempts: Number(row.attempts),
  nextAt: String(row.next_at),
  deliveredAt: (row.delivered_at as string | null) ?? null,
  failedAt: (row.failed_at as string | null) ?? null,
  lastError: (row.last_error as string | null) ?? null,
  createdAt: String(row.created_at),
});

export interface RunStoreOptions {
  /** false for a database whose schema is initialized by the handoff writer. */
  initialize?: boolean;
}

export class RunStore {
  private readonly db: Database;
  private readonly ownsDb: boolean;

  constructor(path: string | Database, options: RunStoreOptions = {}) {
    this.ownsDb = typeof path === "string";
    if (typeof path === "string") {
      this.db = new Database(path, { create: true, strict: true });
      if (path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA busy_timeout = 5000");
    } else {
      this.db = path;
    }
    if (options.initialize !== false) {
      this.db.exec(`CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        agent TEXT NOT NULL, persona TEXT NOT NULL, caller TEXT NOT NULL, caller_name TEXT,
        requested_by TEXT, correlation_id TEXT, metadata TEXT, input TEXT, model TEXT,
        timeout_seconds INTEGER NOT NULL, max_turns INTEGER,
        idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
        status TEXT NOT NULL, error TEXT, output TEXT, text TEXT, follow_ups INTEGER NOT NULL DEFAULT 0,
        identity TEXT NOT NULL, session_id TEXT, sandbox_id TEXT, prompt_id TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, updated_at TEXT NOT NULL, deadline_at TEXT NOT NULL,
        UNIQUE (caller, idempotency_key)
      )`);
      const have = new Set((this.db.query("PRAGMA table_info(runs)").all() as { name: string }[]).map((column) => column.name));
      for (const [column, type] of ADDED_COLUMNS) {
        if (!have.has(column)) this.db.exec(`ALTER TABLE runs ADD COLUMN ${column} ${type}`);
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS runs_session ON runs (session_id)");
      this.db.exec(`CREATE TABLE IF NOT EXISTS run_webhooks (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, caller TEXT NOT NULL, url TEXT NOT NULL, body TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, delivered_at TEXT, failed_at TEXT, last_error TEXT,
        created_at TEXT NOT NULL
      )`);
      this.db.exec("CREATE INDEX IF NOT EXISTS run_webhooks_due ON run_webhooks (next_at) WHERE delivered_at IS NULL AND failed_at IS NULL");
    }
  }

  close() {
    if (this.ownsDb) this.db.close();
  }


  addWebhook(delivery: WebhookDelivery) {
    this.db
      .query("INSERT OR IGNORE INTO run_webhooks (id, run_id, caller, url, body, attempts, next_at, delivered_at, failed_at, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(delivery.id, delivery.runId, delivery.caller, delivery.url, delivery.body, delivery.attempts, delivery.nextAt, delivery.deliveredAt, delivery.failedAt, delivery.lastError, delivery.createdAt);
  }

  /** The deliveries that are due at `now`, oldest first. */
  dueWebhooks(now: string, limit = 50): WebhookDelivery[] {
    return (
      this.db.query("SELECT * FROM run_webhooks WHERE delivered_at IS NULL AND failed_at IS NULL AND next_at <= ? ORDER BY created_at, rowid LIMIT ?").all(now, limit) as Record<string, unknown>[]
    ).map(deliveryFromRow);
  }

  updateWebhook(id: string, patch: { attempts: number; nextAt: string; deliveredAt?: string | null; failedAt?: string | null; lastError?: string | null }) {
    this.db
      .query("UPDATE run_webhooks SET attempts = ?, next_at = ?, delivered_at = ?, failed_at = ?, last_error = ? WHERE id = ?")
      .run(patch.attempts, patch.nextAt, patch.deliveredAt ?? null, patch.failedAt ?? null, patch.lastError ?? null, id);
  }

  webhooks(runId: string): WebhookDelivery[] {
    return (this.db.query("SELECT * FROM run_webhooks WHERE run_id = ? ORDER BY created_at, rowid").all(runId) as Record<string, unknown>[]).map(deliveryFromRow);
  }

  /** The run of a Sand session (the output tools find their run this way). */
  bySession(sessionId: string): RunRecord | null {
    const row = this.db.query("SELECT * FROM runs WHERE session_id = ? ORDER BY created_at DESC LIMIT 1").get(sessionId) as Record<string, unknown> | null;
    return row ? fromRow(row) : null;
  }

  /** Insert the run, or give the run of the same caller and key (then `created` is false). */
  insert(run: RunRecord): { run: RunRecord; created: boolean } {
    const fields = Object.keys(COLUMNS) as (keyof RunRecord)[];
    const result = this.db
      .query(`INSERT INTO runs (${fields.map((f) => COLUMNS[f]).join(", ")}) VALUES (${fields.map(() => "?").join(", ")}) ON CONFLICT (caller, idempotency_key) DO NOTHING`)
      .run(...fields.map((f) => toRow(f, run[f])));
    if (result.changes === 1) return { run, created: true };
    return { run: this.byKey(run.caller, run.idempotencyKey)!, created: false };
  }

  get(id: string): RunRecord | null {
    const row = this.db.query("SELECT * FROM runs WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row ? fromRow(row) : null;
  }

  byKey(caller: string, key: string): RunRecord | null {
    const row = this.db.query("SELECT * FROM runs WHERE caller = ? AND idempotency_key = ?").get(caller, key) as Record<string, unknown> | null;
    return row ? fromRow(row) : null;
  }

  update(id: string, patch: Partial<RunRecord>): RunRecord {
    const fields = (Object.keys(patch) as (keyof RunRecord)[]).filter((f) => f !== "id");
    if (fields.length > 0) {
      this.db.query(`UPDATE runs SET ${fields.map((f) => `${COLUMNS[f]} = ?`).join(", ")} WHERE id = ?`).run(...fields.map((f) => toRow(f, patch[f])), id);
    }
    return this.get(id)!;
  }

  /** Finished runs whose sandbox delete is to do or failed, with fewer than `maxAttempts` tries (for a sweep). */
  cleanupDue(maxAttempts: number, limit = 100): RunRecord[] {
    return (
      this.db
        .query("SELECT * FROM runs WHERE sandbox_cleanup IN ('pending', 'failed') AND sandbox_cleanup_attempts < ? ORDER BY finished_at, created_at LIMIT ?")
        .all(maxAttempts, limit) as Record<string, unknown>[]
    ).map(fromRow);
  }

  /** The runs that are not finished (for a sweep). */
  active(limit = 100): RunRecord[] {
    return (this.db.query("SELECT * FROM runs WHERE status IN ('queued', 'running', 'resuming') ORDER BY created_at LIMIT ?").all(limit) as Record<string, unknown>[]).map(fromRow);
  }
}
