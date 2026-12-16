/**
 * The store of runs (docs/runs.md): one SQLite row for each run, with its input, its output and the references to
 * its Sand session. The transcript stays in Sand. The schema is in src/schema.ts.
 */
import { openSqliteFile, SqliteDb, type Db, type Tx } from "../db.ts";
import type { QuestionView } from "../questions.ts";
import { migrateSqlite } from "../schema.ts";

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

/** The agent's open questions of a run with the question route `owner`, and since when the run waits. */
export interface RunWaiting {
  since: string;
  questions: QuestionView[];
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
  /**
   * Who answers the agent's questions: `off` (the default; the agent has no ask tool and decides) or `owner` (the
   * person of the run: `owner`, else `requestedBy`). Null in a record from before: `off`.
   */
  questions: "off" | "owner" | null;
  /** The open questions while the run waits for its person; null when it does not wait. */
  waiting: RunWaiting | null;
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

const JSON_FIELDS = new Set(["metadata", "input", "error", "output", "outputs", "invalid", "repositories", "waiting"]);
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
  questions: "questions",
  waiting: "waiting",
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

export class RunStore {
  readonly db: Db;
  private readonly ownsDb: boolean;

  /**
   * A SQLite file (or ":memory:" for a test), opened and migrated here; or a `Db` whose schema is ready (`migrate` in
   * src/schema.ts), shared with the conversation store.
   */
  constructor(source: string | Db) {
    this.ownsDb = typeof source === "string";
    if (typeof source === "string") {
      const sqlite = openSqliteFile(source);
      migrateSqlite(sqlite);
      this.db = SqliteDb.of(sqlite);
    } else {
      this.db = source;
    }
  }

  async close() {
    if (this.ownsDb) await this.db.close();
  }

  async addWebhook(delivery: WebhookDelivery) {
    await this.db.run(
      "INSERT OR IGNORE INTO run_webhooks (id, run_id, caller, url, body, attempts, next_at, delivered_at, failed_at, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      delivery.id, delivery.runId, delivery.caller, delivery.url, delivery.body, delivery.attempts, delivery.nextAt, delivery.deliveredAt, delivery.failedAt, delivery.lastError, delivery.createdAt,
    );
  }

  /** The deliveries that are due at `now`, oldest first. */
  async dueWebhooks(now: string, limit = 50): Promise<WebhookDelivery[]> {
    const rows = await this.db.all("SELECT * FROM run_webhooks WHERE delivered_at IS NULL AND failed_at IS NULL AND next_at <= ? ORDER BY created_at, rowid LIMIT ?", now, limit);
    return rows.map(deliveryFromRow);
  }

  async updateWebhook(id: string, patch: { attempts: number; nextAt: string; deliveredAt?: string | null; failedAt?: string | null; lastError?: string | null }) {
    await this.db.run(
      "UPDATE run_webhooks SET attempts = ?, next_at = ?, delivered_at = ?, failed_at = ?, last_error = ? WHERE id = ?",
      patch.attempts, patch.nextAt, patch.deliveredAt ?? null, patch.failedAt ?? null, patch.lastError ?? null, id,
    );
  }

  async webhooks(runId: string): Promise<WebhookDelivery[]> {
    return (await this.db.all("SELECT * FROM run_webhooks WHERE run_id = ? ORDER BY created_at, rowid", runId)).map(deliveryFromRow);
  }

  /** The run of a Sand session (the output tools find their run this way). */
  async bySession(sessionId: string, db: Tx = this.db): Promise<RunRecord | null> {
    const row = await db.get("SELECT * FROM runs WHERE session_id = ? ORDER BY created_at DESC LIMIT 1", sessionId);
    return row ? fromRow(row) : null;
  }

  /** Insert the run, or give the run of the same caller and key (then `created` is false). */
  async insert(run: RunRecord): Promise<{ run: RunRecord; created: boolean }> {
    const fields = Object.keys(COLUMNS) as (keyof RunRecord)[];
    const result = await this.db.run(
      `INSERT INTO runs (${fields.map((f) => COLUMNS[f]).join(", ")}) VALUES (${fields.map(() => "?").join(", ")}) ON CONFLICT (caller, idempotency_key) DO NOTHING`,
      ...fields.map((f) => toRow(f, run[f])),
    );
    if (result.changes === 1) return { run, created: true };
    return { run: (await this.byKey(run.caller, run.idempotencyKey))!, created: false };
  }

  async get(id: string, db: Tx = this.db): Promise<RunRecord | null> {
    const row = await db.get("SELECT * FROM runs WHERE id = ?", id);
    return row ? fromRow(row) : null;
  }

  async byKey(caller: string, key: string): Promise<RunRecord | null> {
    const row = await this.db.get("SELECT * FROM runs WHERE caller = ? AND idempotency_key = ?", caller, key);
    return row ? fromRow(row) : null;
  }

  /** Change the fields of `patch` and give the run after the change: one statement (UPDATE … RETURNING). */
  async update(id: string, patch: Partial<RunRecord>, db: Tx = this.db): Promise<RunRecord> {
    const fields = (Object.keys(patch) as (keyof RunRecord)[]).filter((f) => f !== "id");
    if (fields.length === 0) return (await this.get(id, db))!;
    const [row] = await db.returning(`UPDATE runs SET ${fields.map((f) => `${COLUMNS[f]} = ?`).join(", ")} WHERE id = ? RETURNING *`, ...fields.map((f) => toRow(f, patch[f])), id);
    return (row ? fromRow(row) : null)!;
  }

  /** Finished runs whose sandbox delete is to do or failed, with fewer than `maxAttempts` tries (for a sweep). */
  async cleanupDue(maxAttempts: number, limit = 100): Promise<RunRecord[]> {
    const rows = await this.db.all("SELECT * FROM runs WHERE sandbox_cleanup IN ('pending', 'failed') AND sandbox_cleanup_attempts < ? ORDER BY finished_at, created_at LIMIT ?", maxAttempts, limit);
    return rows.map(fromRow);
  }

  /** The runs that are not finished (for a sweep). */
  async active(limit = 100): Promise<RunRecord[]> {
    return (await this.db.all("SELECT * FROM runs WHERE status IN ('queued', 'running', 'resuming') ORDER BY created_at LIMIT ?", limit)).map(fromRow);
  }
}
