/**
 * The database of a test: an in-memory SQLite database (the default), or, with AGENTPLANE_TEST_SQLITELESS_URL, the
 * remote store on a local sqliteless (src/db-libsql.ts; the CI job "test-sqliteless"). Thus the same tests run on
 * both stores.
 *
 * - AGENTPLANE_TEST_SQLITELESS_URL: http://localhost:7775/<db>/ (an open sqliteless, SQLITELESS_OPEN=true).
 * - AGENTPLANE_TEST_SQLITELESS_TOKEN: its token, if it has one.
 *
 * The remote database is one for all the tests: each `openTestDb` empties it (one batch). The first one in a process
 * drops every table and makes the schema again, so a database left by an older schema does not matter.
 */
import { openSqliteFile, SqliteDb, type Db } from "../src/db.ts";
import { LibsqlDb } from "../src/db-libsql.ts";
import { migrate, migrateSqlite, TABLES } from "../src/schema.ts";
import { ConversationStore, type StoreOptions } from "../src/store.ts";
import { RunStore } from "../src/runs/store.ts";

const url = process.env.AGENTPLANE_TEST_SQLITELESS_URL?.trim() ?? "";
const token = process.env.AGENTPLANE_TEST_SQLITELESS_TOKEN?.trim() ?? "";
export const usesSqliteless = url !== "";

let remote: LibsqlDb | null = null;

async function dropAll(db: Db) {
  const tables = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_litestream_%'");
  // The children before their parents: sqliteless enforces the foreign keys, and a DROP deletes the rows first.
  const names = [...TABLES.filter((table) => tables.some(({ name }) => name === table)), ...tables.map(({ name }) => name).filter((name) => !TABLES.includes(name))];
  await db.batch(names.map((name) => ({ sql: `DROP TABLE IF EXISTS "${name.replaceAll('"', '""')}"` })));
}

/** An empty database with the schema. */
export async function openTestDb(): Promise<Db> {
  if (!usesSqliteless) {
    const sqlite = openSqliteFile(":memory:");
    migrateSqlite(sqlite);
    return SqliteDb.of(sqlite);
  }
  if (!remote) {
    remote = LibsqlDb.open({ url, ...(token ? { authToken: token } : {}) });
    await dropAll(remote);
    await migrate(remote);
  } else {
    await remote.batch(TABLES.map((table) => ({ sql: `DELETE FROM ${table}` })));
  }
  return remote;
}

/** The two stores of a test on one empty database. */
export async function testStores(options: StoreOptions | (() => Date) = {}) {
  const db = await openTestDb();
  return { db, conversations: new ConversationStore(db, options), runs: new RunStore(db) };
}
