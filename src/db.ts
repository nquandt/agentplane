/**
 * A small async SQL layer with two stores (decision AP-3: SQLite only):
 * - SqliteDb (here), on bun:sqlite: a local file, or the handoff's database (src/handoff.ts) with Litestream. The
 *   default.
 * - LibsqlDb (db-libsql.ts), on a remote SQLite database over Hrana (sqliteless). Selected by AGENTPLANE_DB_URL.
 *
 * The same pattern as Orchestra's store (nquandt/orchestra: services/orchestra-control/src/db.ts). The rules:
 * - Write the SQL with `?` for each parameter.
 * - Times are ISO 8601 text in UTC. JSON values are TEXT. A boolean is an INTEGER, 1 or 0.
 * - A change with more than one write and no read between them is a `batch` (one round trip on the remote store). A
 *   read, then a write that depends on it, is a `tx`.
 */
import { Database } from "bun:sqlite";
import { UnavailableError } from "@agentplane/handoff";

export type Row = Record<string, unknown>;

export interface Statement {
  sql: string;
  params?: readonly unknown[];
}

export interface Tx {
  all<T = Row>(sql: string, ...params: unknown[]): Promise<T[]>;
  get<T = Row>(sql: string, ...params: unknown[]): Promise<T | null>;
  /** A write. `changes`: the rows that it changed. */
  run(sql: string, ...params: unknown[]): Promise<{ changes: number }>;
  /** A write with `RETURNING`: the rows that it gives. */
  returning<T = Row>(sql: string, ...params: unknown[]): Promise<T[]>;
  /**
   * Run write statements in order, in this transaction (Db: in a transaction of their own). On a remote store this is
   * one round trip for all of them; use it where a change has more than one write and no read between them.
   */
  batch(statements: readonly Statement[]): Promise<void>;
}

export interface Db extends Tx {
  /** Run `work` in one transaction. A throw rolls back all its changes. */
  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * Run read statements and give the rows of each, in order. On a remote store this is one round trip; use it where a
   * request reads more than one table.
   */
  reads(statements: readonly Statement[]): Promise<Row[][]>;
  close(): Promise<void>;
}

/** Let only one async task at a time use a resource. */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();
  async run<T>(work: () => Promise<T>): Promise<T> {
    const before = this.tail;
    let release!: () => void;
    this.tail = new Promise((resolve) => (release = resolve));
    await before;
    try {
      return await work();
    } finally {
      release();
    }
  }
}

const sqliteValue = (value: unknown): unknown => (value === undefined ? null : typeof value === "boolean" ? (value ? 1 : 0) : value);
const sqliteParams = (params: readonly unknown[]) => params.map(sqliteValue) as never[];

function sqliteTx(db: Database): Tx {
  return {
    async all<T>(sql: string, ...params: unknown[]) {
      return db.query(sql).all(...sqliteParams(params)) as T[];
    },
    async get<T>(sql: string, ...params: unknown[]) {
      return (db.query(sql).get(...sqliteParams(params)) as T | null) ?? null;
    },
    async run(sql: string, ...params: unknown[]) {
      const { changes } = db.query(sql).run(...sqliteParams(params));
      return { changes };
    },
    async returning<T>(sql: string, ...params: unknown[]) {
      return db.query(sql).all(...sqliteParams(params)) as T[];
    },
    async batch(statements) {
      for (const { sql, params = [] } of statements) db.query(sql).run(...sqliteParams(params));
    },
  };
}

/**
 * Where the SQLite connections come from. A plain file has one connection for both. With the handoff library
 * (@agentplane/handoff, src/handoff.ts), reads use the writer's file or, on a copy that is not the writer, the
 * read-only copy in Blob Storage; a write waits a short time for the writer role, else it throws UnavailableError (HTTP
 * 503, api.ts).
 */
export interface SqliteSource {
  read(): Database;
  write(): Promise<Database>;
  close(): Promise<void> | void;
}

/** Open a SQLite file to write, with the pragmas that Litestream recommends. */
export function openSqliteFile(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  // Litestream locks the file for a short time at a checkpoint. A write must wait, not fail.
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
  return db;
}

/**
 * The write gate of the handoff (closeSqliteGate) sets `PRAGMA query_only` on the writer before its last sync, and a
 * copy that is not the writer is read-only. A write there gets SQLITE_READONLY from SQLite: the caller gets
 * UnavailableError (HTTP 503 with Retry-After), not a 500.
 */
function notWriter(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code === "SQLITE_READONLY" ? new UnavailableError("this instance is not the writer now") : error;
}

async function writerOnly<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw notWriter(error);
  }
}

export class SqliteDb implements Db {
  private readonly lock = new Mutex();

  constructor(private readonly source: SqliteSource) {}

  /** A file, or ":memory:" for a test. */
  static open(path: string): SqliteDb {
    return SqliteDb.of(openSqliteFile(path));
  }

  /** One connection for reads and writes. */
  static of(db: Database): SqliteDb {
    return new SqliteDb({ read: () => db, write: async () => db, close: () => db.close() });
  }

  async all<T>(sql: string, ...params: unknown[]) {
    return writerOnly(() => sqliteTx(this.source.read()).all<T>(sql, ...params));
  }
  async get<T>(sql: string, ...params: unknown[]) {
    return writerOnly(() => sqliteTx(this.source.read()).get<T>(sql, ...params));
  }
  async reads(statements: readonly Statement[]): Promise<Row[][]> {
    return writerOnly(async () => {
      const db = this.source.read();
      return statements.map(({ sql, params = [] }) => db.query(sql).all(...sqliteParams(params)) as Row[]);
    });
  }
  run(sql: string, ...params: unknown[]) {
    return this.tx((tx) => tx.run(sql, ...params));
  }
  returning<T>(sql: string, ...params: unknown[]) {
    return this.tx((tx) => tx.returning<T>(sql, ...params));
  }
  batch(statements: readonly Statement[]): Promise<void> {
    return this.tx((tx) => tx.batch(statements));
  }

  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.lock.run(async () => {
      const db = await this.source.write();
      // After the write gate of the handoff, BEGIN IMMEDIATE fails at once with SQLITE_READONLY (notWriter).
      try {
        db.exec("BEGIN IMMEDIATE");
      } catch (error) {
        throw notWriter(error);
      }
      try {
        const result = await work(sqliteTx(db));
        db.exec("COMMIT");
        return result;
      } catch (error) {
        if (db.inTransaction) db.exec("ROLLBACK");
        throw notWriter(error);
      }
    });
  }

  async close(): Promise<void> {
    await this.source.close();
  }
}
