import { copyFile, mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import { BlobLock, Handoff, LitestreamReplica, UnavailableError, type AzureReplicaOptions, type HandoffOptions, type Replica } from "@agentplane/handoff";
import { openSqliteFile, SqliteDb } from "./db.ts";

export interface ReplicatedDatabaseOptions extends AzureReplicaOptions {
  databasePath: string;
  legacyPath?: string;
  initialize: (db: Database) => void;
  log?: (message: string) => void;
  handoffOptions?: Partial<Pick<HandoffOptions<Database>, "leaseSeconds" | "renewMs" | "retryMs" | "holdMs" | "checkMs">>;
}

export interface ReplicatedDatabase {
  /** A synchronous surface on the handoff's connection (tests and tools). */
  db: Database;
  /** The stores' `Db`: reads on the handoff's connection; a write waits a short time for the writer role. */
  store: SqliteDb;
  handoff: Handoff<Database>;
}

function isReadOnly(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "SQLITE_READONLY";
}

function failIfReadOnly(error: unknown, handoff: Handoff<Database>): never {
  if (!isReadOnly(error)) throw error;
  void handoff.write().catch(() => {});
  throw new UnavailableError("this instance is not the writer now");
}

function statementProxy<T extends object>(statement: T, handoff: Handoff<Database>): T {
  return new Proxy(statement, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        try {
          return value.apply(target, args);
        } catch (error) {
          return failIfReadOnly(error, handoff);
        }
      };
    },
  });
}

/** A stable synchronous SQLite surface that follows the handoff's active local or Blob VFS connection. */
export function handoffDatabase(handoff: Handoff<Database>): Database {
  return new Proxy({} as Database, {
    get(_target, property) {
      const db = handoff.read();
      if (property === "query") {
        return (sql: string) => statementProxy(db.query(sql), handoff);
      }
      if (property === "transaction") {
        return (callback: () => unknown) => {
          const transaction = db.transaction(callback);
          return () => {
            try {
              return transaction();
            } catch (error) {
              return failIfReadOnly(error, handoff);
            }
          };
        };
      }
      const value = Reflect.get(db, property, db);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        try {
          return value.apply(db, args);
        } catch (error) {
          return failIfReadOnly(error, handoff);
        }
      };
    },
  });
}

/** Wrap the replica so the first writer imports a legacy share database only when Blob has no replica. */
export function importLegacyReplica(
  replica: Replica<Database>,
  legacyPath: string | undefined,
  log: (message: string) => void = (message) => console.log(`agentplane: ${message}`),
): Replica<Database> {
  return {
    exists: () => replica.exists(),
    openReader: () => replica.openReader(),
    async restore(path) {
      await replica.restore(path);
      if (await replica.exists() || !legacyPath || !existsSync(legacyPath)) return;
      const localJournal = `${path}-journal`;
      await rm(localJournal, { force: true });
      await copyFile(legacyPath, path);
      const legacyJournal = `${legacyPath}-journal`;
      if (existsSync(legacyJournal)) await copyFile(legacyJournal, localJournal);
      let result: string;
      try {
        const imported = new Database(path, { create: false, strict: true });
        try {
          result = imported.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check ?? "";
        } finally {
          imported.close();
        }
      } catch (error) {
        await rm(path, { force: true });
        await rm(localJournal, { force: true });
        throw new Error(`the legacy SQLite database failed PRAGMA integrity_check: ${error}`, { cause: error });
      }
      if (result !== "ok") {
        await rm(path, { force: true });
        await rm(localJournal, { force: true });
        throw new Error(`the legacy SQLite database failed PRAGMA integrity_check: ${result || "no result"}`);
      }
      log(`imported the legacy database from ${legacyPath}`);
    },
    replicate: (path) => replica.replicate(path),
  };
}

export async function openReplicatedDatabase(options: ReplicatedDatabaseOptions): Promise<ReplicatedDatabase> {
  const { databasePath, legacyPath, initialize, log, handoffOptions, ...replicaOptions } = options;
  await mkdir(dirname(databasePath), { recursive: true });
  const replica = importLegacyReplica(new LitestreamReplica(replicaOptions), legacyPath, log);
  const handoff = new Handoff<Database>({
    ...handoffOptions,
    lock: new BlobLock(replicaOptions),
    replica,
    path: databasePath,
    openWriter(path) {
      const db = openSqliteFile(path);
      try {
        initialize(db);
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    },
    log,
  });
  await handoff.start();
  const store = new SqliteDb({ read: () => handoff.read(), write: () => handoff.write(), close: () => handoff.close() });
  return { db: handoffDatabase(handoff), store, handoff };
}
