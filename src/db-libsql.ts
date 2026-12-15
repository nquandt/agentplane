/**
 * A second `Db` (db.ts) on a remote SQLite database served over Hrana, the libSQL protocol: sqliteless
 * (github.com/nquandt/sqliteless), where the lease, the restore and Litestream run inside the database service, not in
 * this process. Selected by AGENTPLANE_DB_URL (main.ts); the default store stays SqliteDb. The same code as
 * Orchestra's (nquandt/orchestra: services/orchestra-control/src/db-libsql.ts).
 *
 * - The client is `@libsql/client/web` (HTTP and WebSocket only): no native module in the image. A `file:` URL is not
 *   supported by it; the default store covers a local file.
 * - `tx` is a Hrana interactive transaction (`client.transaction("write")`: BEGIN IMMEDIATE on the server). It is held
 *   across `await`, as SqliteDb's is; the server keeps one writer connection, so a slow `work` blocks the other writers.
 *   The mutex keeps the writes of this process one at a time, as in SqliteDb, so the server sees no busy wait from us.
 * - Values: integers come back as JS numbers (`intMode: "number"`; a value past 2^53-1 throws RangeError), a boolean
 *   argument is 1 or 0, `undefined` is NULL.
 * - Rows are copied to plain objects: libSQL rows are array-like objects with the columns as extra properties.
 */
import { createClient, type Client, type InValue, type ResultSet, type Transaction } from "@libsql/client/web";
import { UnavailableError } from "@agentplane/handoff";
import { Mutex, type Db, type Row, type Statement, type Tx } from "./db.ts";

export interface LibsqlSettings {
  /** http(s)://host/<db>/ (sqliteless: the database URL, ending in /). */
  url: string;
  /** The bearer token of the database (sqliteless token mode); unset for an open local server. */
  authToken?: string;
}

const libsqlValue = (value: unknown): InValue => (value === undefined ? null : typeof value === "boolean" ? (value ? 1 : 0) : (value as InValue));

function rows<T>(result: ResultSet): T[] {
  const { columns } = result;
  return result.rows.map((row) => {
    const plain: Row = {};
    for (let i = 0; i < columns.length; i++) plain[columns[i]!] = row[i];
    return plain as T;
  });
}

/**
 * The database service is not there for a moment: a restart, a handover to a new revision, or a cold start behind the
 * ingress (502/503/504, a reset or refused connection, a closed stream). The libSQL client does not retry; the caller
 * gets UnavailableError (HTTP 503 with Retry-After, api.ts), as for a copy that is not the writer in SqliteDb.
 *
 * The shapes (@libsql/client 0.18 on Bun): a reset is an Error with code ECONNRESET, a refused connection one with
 * code ConnectionRefused; a gateway status is a LibsqlError (SERVER_ERROR) whose cause, an HttpServerError, has `status`.
 * Thus the check walks the causes.
 */
export function unavailable(error: unknown): unknown {
  const seen = new Set<unknown>();
  for (let current = error; typeof current === "object" && current !== null && !seen.has(current);) {
    seen.add(current);
    const e = current as { code?: unknown; message?: unknown; cause?: unknown; status?: unknown };
    const text = `${String(e.code ?? "")} ${String(e.message ?? "")}`;
    if (UNAVAILABLE_STATUS.has(Number(e.status)) || UNAVAILABLE_TEXT.test(text)) {
      return new UnavailableError(`the database is not available now: ${String(e.message ?? error)}`);
    }
    current = e.cause;
  }
  return error;
}

const UNAVAILABLE_STATUS = new Set([502, 503, 504]);
const UNAVAILABLE_TEXT = /ECONNRESET|ECONNREFUSED|ConnectionRefused|socket connection was closed|HTTP status 50[234]|STREAM_EXPIRED|stream .*closed/i;

async function guard<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw unavailable(error);
  }
}

type Executor = Pick<Client, "execute" | "batch"> | Pick<Transaction, "execute" | "batch">;

const libsqlStatement = ({ sql, params = [] }: Statement) => ({ sql, args: params.map(libsqlValue) });

function libsqlTx(target: Executor): Tx {
  const execute = (sql: string, params: unknown[]) => target.execute({ sql, args: params.map(libsqlValue) });
  return {
    async all<T>(sql: string, ...params: unknown[]) {
      return rows<T>(await execute(sql, params));
    },
    async get<T>(sql: string, ...params: unknown[]) {
      return rows<T>(await execute(sql, params))[0] ?? null;
    },
    async run(sql: string, ...params: unknown[]) {
      const result = await execute(sql, params);
      return { changes: result.rowsAffected };
    },
    async returning<T>(sql: string, ...params: unknown[]) {
      return rows<T>(await execute(sql, params));
    },
    async batch(statements) {
      if (statements.length === 0) return;
      // One round trip; within a transaction the statements share it (Hrana batch on the stream of the transaction).
      await target.batch(statements.map(libsqlStatement));
    },
  };
}

export class LibsqlDb implements Db {
  private readonly lock = new Mutex();

  constructor(private readonly client: Client) {}

  static open(settings: LibsqlSettings): LibsqlDb {
    return new LibsqlDb(createClient({ url: settings.url, ...(settings.authToken ? { authToken: settings.authToken } : {}), intMode: "number" }));
  }

  all<T>(sql: string, ...params: unknown[]) {
    return guard(libsqlTx(this.client).all<T>(sql, ...params));
  }
  get<T>(sql: string, ...params: unknown[]) {
    return guard(libsqlTx(this.client).get<T>(sql, ...params));
  }
  /** One request: the server runs the statements in one read transaction. */
  async reads(statements: readonly Statement[]): Promise<Row[][]> {
    if (statements.length === 0) return [];
    const results = await guard(this.client.batch(statements.map(libsqlStatement), "read"));
    return results.map((result) => rows<Row>(result));
  }
  run(sql: string, ...params: unknown[]) {
    return guard(this.lock.run(() => libsqlTx(this.client).run(sql, ...params)));
  }
  returning<T>(sql: string, ...params: unknown[]) {
    return guard(this.lock.run(() => libsqlTx(this.client).returning<T>(sql, ...params)));
  }
  /** One request: the server runs the statements in one write transaction. */
  async batch(statements: readonly Statement[]): Promise<void> {
    if (statements.length === 0) return;
    await guard(this.lock.run(() => this.client.batch(statements.map(libsqlStatement), "write")));
  }

  /**
   * A commit that fails on the network (UnavailableError) may still have committed on the server: the client cannot
   * tell. A retry of the request is safe where the write is idempotent (a client request ID), as for Agent Plane's
   * inputs, messages and runs.
   */
  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return guard(this.lock.run(async () => {
      const transaction = await this.client.transaction("write");
      try {
        const result = await work(libsqlTx(transaction));
        await transaction.commit();
        return result;
      } catch (error) {
        try {
          await transaction.rollback();
        } catch {
          // The stream may be gone (a restart of the server); the server rolls back a closed stream itself.
        }
        throw error;
      } finally {
        transaction.close();
      }
    }));
  }

  async close(): Promise<void> {
    this.client.close();
  }
}

/** The variables of the file store: none of them goes with AGENTPLANE_DB_URL. */
const FILE_STORE_VARIABLES = ["AGENTPLANE_DB", "AGENTPLANE_LEGACY_DB", "AGENTPLANE_REPLICA_ACCOUNT", "AGENTPLANE_REPLICA_CONTAINER", "AGENTPLANE_REPLICA_PATH"];

/**
 * The remote store's settings from the environment (main.ts): null when AGENTPLANE_DB_URL is not set (the file store),
 * else the URL and the token; a string is the reason to refuse the start.
 * - AGENTPLANE_DB_URL: http(s)://host/<db>/, with no credentials, query or fragment.
 * - AGENTPLANE_DB_TOKEN: the database's bearer token. Required unless `dev` (dev sign-in, a local open sqliteless).
 * - The file store's variables (AGENTPLANE_DB, AGENTPLANE_LEGACY_DB, AGENTPLANE_REPLICA_*) must not be set with it.
 */
export function libsqlSettings(env: Record<string, string | undefined>, dev: boolean): LibsqlSettings | string | null {
  const url = env.AGENTPLANE_DB_URL?.trim() || "";
  const token = env.AGENTPLANE_DB_TOKEN?.trim() || "";
  if (!url) return token ? "AGENTPLANE_DB_TOKEN is set without AGENTPLANE_DB_URL" : null;
  const both = FILE_STORE_VARIABLES.filter((name) => env[name]);
  if (both.length > 0) return `AGENTPLANE_DB_URL (the remote store) and ${both.join(", ")} (the file store) are set: set one store only`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "AGENTPLANE_DB_URL must be an http(s) URL";
  }
  if (!(parsed.protocol === "https:" || parsed.protocol === "http:") || parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.pathname.endsWith("/")) {
    return "AGENTPLANE_DB_URL must be http(s)://<host>/<database>/ with no credentials, query or fragment";
  }
  if (!token && !dev) return "AGENTPLANE_DB_TOKEN must be set with AGENTPLANE_DB_URL";
  return { url, ...(token ? { authToken: token } : {}) };
}
