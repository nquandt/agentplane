/**
 * The schema of Agent Plane's database: the conversation store (src/store.ts) and the run store (src/runs/store.ts) in
 * one SQLite database. The changes are additive: a phase 1 database opens, the stores add the new columns and tables,
 * and a private phase 1 conversation becomes a chat whose members are its actors.
 *
 * Two forms of the same steps: `migrateSqlite` on a bun:sqlite connection (synchronous: the handoff's writer runs it
 * when it opens the file, src/handoff.ts), and `migrate` on a `Db` (the remote store, src/db-libsql.ts: one
 * transaction, three round trips). Each statement is on its own: no multi-statement exec over Hrana.
 */
import type { Database } from "bun:sqlite";
import type { Db, Statement } from "./db.ts";

export const CONVERSATION_TABLES = [
  `CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, persona TEXT, environment TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('team', 'private')), title TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, create_request_id TEXT NOT NULL,
  sand_sandbox_id TEXT NOT NULL, sand_session_id TEXT NOT NULL,
  UNIQUE (created_by, create_request_id)
)`,
  "CREATE INDEX IF NOT EXISTS conversations_agent ON conversations (agent_id, created_at)",
  `CREATE TABLE IF NOT EXISTS conversation_actors (
  conversation_id TEXT NOT NULL REFERENCES conversations (id), principal TEXT NOT NULL, first_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, principal)
)`,
  `CREATE TABLE IF NOT EXISTS inputs (
  conversation_id TEXT NOT NULL REFERENCES conversations (id), actor TEXT NOT NULL, client_request_id TEXT NOT NULL,
  sand_prompt_id TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, actor, client_request_id)
)`,
  "CREATE INDEX IF NOT EXISTS inputs_prompt ON inputs (conversation_id, sand_prompt_id)",
  `CREATE TABLE IF NOT EXISTS members (
  conversation_id TEXT NOT NULL REFERENCES conversations (id), principal TEXT NOT NULL, added_by TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, principal)
)`,
  "CREATE INDEX IF NOT EXISTS members_principal ON members (principal)",
  `CREATE TABLE IF NOT EXISTS people (
  principal TEXT PRIMARY KEY, name TEXT, groups_json TEXT NOT NULL DEFAULT '[]', groups_overage INTEGER NOT NULL DEFAULT 0,
  roles_json TEXT NOT NULL DEFAULT '[]', last_seen TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS item_times (
  conversation_id TEXT NOT NULL REFERENCES conversations (id), item_id TEXT NOT NULL, first_seen TEXT NOT NULL,
  PRIMARY KEY (conversation_id, item_id)
)`,
  `CREATE TABLE IF NOT EXISTS item_ends (
  conversation_id TEXT NOT NULL REFERENCES conversations (id), item_id TEXT NOT NULL, ended_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, item_id)
)`,
  `CREATE TABLE IF NOT EXISTS thread_messages (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations (id), actor TEXT NOT NULL,
  client_request_id TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL,
  seq_base INTEGER NOT NULL, seq_n INTEGER NOT NULL, addressed INTEGER NOT NULL, sand_prompt_id TEXT, context_of TEXT,
  UNIQUE (conversation_id, actor, client_request_id)
)`,
  "CREATE INDEX IF NOT EXISTS thread_messages_order ON thread_messages (conversation_id, seq_base, seq_n)",
  `CREATE TABLE IF NOT EXISTS interrupts (
  conversation_id TEXT NOT NULL REFERENCES conversations (id), sand_prompt_id TEXT NOT NULL, actor TEXT NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY (conversation_id, sand_prompt_id)
)`,
];

/** The columns that phase 1b added to `conversations`. */
const CONVERSATION_COLUMNS: [string, string][] = [
  ["kind", "TEXT"],
  ["team", "TEXT NOT NULL DEFAULT ''"],
  ["last_activity_at", "TEXT"],
  ["status", "TEXT NOT NULL DEFAULT 'idle'"],
  ["sand_last_seq", "INTEGER NOT NULL DEFAULT 0"],
];

/** After the new columns: give phase 1 records a kind, members and an activity time. */
const CONVERSATION_UPGRADE = [
  "UPDATE conversations SET last_activity_at = created_at WHERE last_activity_at IS NULL",
  // A phase 1 private conversation is a chat; its actors are its members. A phase 1 team conversation is a thread.
  `INSERT OR IGNORE INTO members (conversation_id, principal, added_by, added_at)
  SELECT a.conversation_id, a.principal, c.created_by, a.first_at FROM conversation_actors a
  JOIN conversations c ON c.id = a.conversation_id WHERE c.kind IS NULL AND c.visibility = 'private'`,
  "UPDATE conversations SET kind = CASE visibility WHEN 'private' THEN 'chat' ELSE 'thread' END WHERE kind IS NULL",
  "CREATE INDEX IF NOT EXISTS conversations_activity ON conversations (kind, team, last_activity_at)",
];

export const RUN_TABLES = [
  `CREATE TABLE IF NOT EXISTS runs (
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
)`,
  "CREATE INDEX IF NOT EXISTS runs_session ON runs (session_id)",
  `CREATE TABLE IF NOT EXISTS run_webhooks (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, caller TEXT NOT NULL, url TEXT NOT NULL, body TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT NOT NULL, delivered_at TEXT, failed_at TEXT, last_error TEXT,
  created_at TEXT NOT NULL
)`,
  "CREATE INDEX IF NOT EXISTS run_webhooks_due ON run_webhooks (next_at) WHERE delivered_at IS NULL AND failed_at IS NULL",
];

/** The columns added to `runs` after its first version. */
const RUN_COLUMNS: [string, string][] = [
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
  ["questions", "TEXT"],
  ["waiting", "TEXT"],
];

const COLUMNS_QUERY =
  "SELECT 'conversations' AS t, name FROM pragma_table_info('conversations') UNION ALL SELECT 'runs' AS t, name FROM pragma_table_info('runs')";

/** The statements after the tables: the missing columns, then the upgrade of phase 1 records. */
function upgrades(have: { t: string; name: string }[]): string[] {
  const has = new Set(have.map((row) => `${row.t}.${row.name}`));
  const add = (table: string, columns: [string, string][]) =>
    columns.filter(([name]) => !has.has(`${table}.${name}`)).map(([name, type]) => `ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  return [...add("conversations", CONVERSATION_COLUMNS), ...add("runs", RUN_COLUMNS), ...CONVERSATION_UPGRADE];
}

/** Create or upgrade the schema on a bun:sqlite connection, in one transaction. */
export function migrateSqlite(db: Database): void {
  db.transaction(() => {
    for (const statement of [...CONVERSATION_TABLES, ...RUN_TABLES]) db.run(statement);
    const have = db.query<{ t: string; name: string }, []>(COLUMNS_QUERY).all();
    for (const statement of upgrades(have)) db.run(statement);
  })();
}

/** Create or upgrade the schema on a `Db`, in one transaction. */
export async function migrate(db: Db): Promise<void> {
  await db.tx(async (tx) => {
    await tx.batch([...CONVERSATION_TABLES, ...RUN_TABLES].map((sql): Statement => ({ sql })));
    const have = await tx.all<{ t: string; name: string }>(COLUMNS_QUERY);
    await tx.batch(upgrades(have).map((sql): Statement => ({ sql })));
  });
}

/** The tables of the schema, for a test that empties a shared database (test/test-db.ts). */
export const TABLES = ["thread_messages", "interrupts", "item_ends", "item_times", "inputs", "members", "conversation_actors", "conversations", "people", "run_webhooks", "runs"];
