import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { UnavailableError } from "@agentplane/handoff";
import { openSqliteFile, SqliteDb } from "../src/db.ts";
import { libsqlSettings, unavailable } from "../src/db-libsql.ts";
import { migrate } from "../src/schema.ts";
import { ConversationStore } from "../src/store.ts";
import { openTestDb } from "./test-db.ts";

// These run on the test's store: in memory, or the local sqliteless of the CI job "test-sqliteless".
describe("the Db of a test", () => {
  test("a throw in a transaction undoes its writes", async () => {
    const db = await openTestDb();
    await db.run("INSERT INTO people (principal, name, last_seen) VALUES (?, ?, ?)", "user:a", "A", "t");
    await expect(
      db.tx(async (tx) => {
        await tx.run("UPDATE people SET name = ? WHERE principal = ?", "B", "user:a");
        await tx.run("INSERT INTO people (principal, name, last_seen) VALUES (?, ?, ?)", "user:c", "C", "t");
        throw new Error("stop");
      }),
    ).rejects.toThrow("stop");
    expect(await db.all("SELECT principal, name FROM people ORDER BY principal")).toEqual([{ principal: "user:a", name: "A" }]);
  });

  test("a batch is all or nothing", async () => {
    const db = await openTestDb();
    await expect(
      db.batch([
        { sql: "INSERT INTO people (principal, name, last_seen) VALUES (?, ?, ?)", params: ["user:a", "A", "t"] },
        { sql: "INSERT INTO people (principal, name, last_seen) VALUES (?, ?, ?)", params: ["user:a", "again", "t"] },
      ]),
    ).rejects.toThrow();
    expect(await db.all("SELECT principal FROM people")).toEqual([]);
  });

  test("transactions run one at a time: a read-modify-write loses no update", async () => {
    const db = await openTestDb();
    await db.run("INSERT INTO people (principal, name, last_seen) VALUES (?, ?, ?)", "user:a", "0", "t");
    const add = () =>
      db.tx(async (tx) => {
        const row = await tx.get<{ name: string }>("SELECT name FROM people WHERE principal = ?", "user:a");
        await tx.run("UPDATE people SET name = ? WHERE principal = ?", String(Number(row!.name) + 1), "user:a");
      });
    await Promise.all(Array.from({ length: 5 }, add));
    expect(await db.get("SELECT name FROM people WHERE principal = ?", "user:a")).toEqual({ name: "5" });
  });

  test("run counts the changed rows; returning gives the rows; reads gives each statement's rows", async () => {
    const db = await openTestDb();
    expect(await db.run("INSERT INTO people (principal, name, last_seen) VALUES (?, ?, ?), (?, ?, ?)", "user:a", "A", "t", "user:b", "B", "t")).toEqual({ changes: 2 });
    expect(await db.returning("UPDATE people SET name = 'X' WHERE principal = ? RETURNING principal, name", "user:b")).toEqual([{ principal: "user:b", name: "X" }]);
    expect(await db.reads([{ sql: "SELECT COUNT(*) AS n FROM people" }, { sql: "SELECT name FROM people WHERE principal = ?", params: ["user:a"] }])).toEqual([[{ n: 2 }], [{ name: "A" }]]);
  });
});

describe("migrate", () => {
  test("upgrades a phase 1 database, as the file store's start does", async () => {
    const sqlite = new Database(":memory:", { strict: true });
    sqlite.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, persona TEXT, environment TEXT NOT NULL,
        visibility TEXT NOT NULL CHECK (visibility IN ('team', 'private')), title TEXT NOT NULL, created_by TEXT NOT NULL,
        created_at TEXT NOT NULL, create_request_id TEXT NOT NULL, sand_sandbox_id TEXT NOT NULL, sand_session_id TEXT NOT NULL,
        UNIQUE (created_by, create_request_id));
      CREATE TABLE conversation_actors (conversation_id TEXT NOT NULL REFERENCES conversations (id), principal TEXT NOT NULL,
        first_at TEXT NOT NULL, PRIMARY KEY (conversation_id, principal));
      INSERT INTO conversations VALUES ('cnv_p', 'lab', NULL, 'dev', 'private', 'p', 'user:a', '2026-01-01T00:00:00Z', 'r1', 'sbx', 'ses');
      INSERT INTO conversation_actors VALUES ('cnv_p', 'user:a', '2026-01-01T00:00:00Z'), ('cnv_p', 'user:b', '2026-01-01T00:01:00Z');
    `);
    const db = SqliteDb.of(sqlite);
    await migrate(db);
    await migrate(db);
    const store = new ConversationStore(db);
    expect(await store.get("cnv_p")).toMatchObject({ kind: "chat", members: ["user:a", "user:b"], lastActivityAt: "2026-01-01T00:00:00Z", status: "idle" });
    await db.close();
  });
});

describe("SqliteDb", () => {
  test("a write on a copy that may not write is UnavailableError (503 with Retry-After)", async () => {
    const path = `${require("node:os").tmpdir()}/agentplane-${crypto.randomUUID()}.db`;
    openSqliteFile(path).close();
    const reader = new Database(path, { readonly: true });
    const db = new SqliteDb({ read: () => reader, write: async () => reader, close: () => reader.close() });
    await expect(db.run("CREATE TABLE t (x)")).rejects.toBeInstanceOf(UnavailableError);
    await db.close();
  });
});

describe("unavailable: the remote store's transient failures are a 503", () => {
  test("a gateway status, in the cause", () => {
    const error = Object.assign(new Error("SERVER_ERROR: Server returned HTTP status 503"), { cause: Object.assign(new Error("HTTP status 503"), { status: 503 }) });
    expect(unavailable(error)).toBeInstanceOf(UnavailableError);
    expect(unavailable(Object.assign(new Error("bad gateway"), { status: 502 }))).toBeInstanceOf(UnavailableError);
  });

  test("a reset or refused connection, and a closed stream", () => {
    expect(unavailable(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBeInstanceOf(UnavailableError);
    expect(unavailable(Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" }))).toBeInstanceOf(UnavailableError);
    expect(unavailable(new Error("STREAM_EXPIRED: the stream has expired"))).toBeInstanceOf(UnavailableError);
  });

  test("an SQL error stays as it is", () => {
    const error = Object.assign(new Error("SQLITE_CONSTRAINT: UNIQUE constraint failed"), { code: "SQLITE_CONSTRAINT" });
    expect(unavailable(error)).toBe(error);
    const denied = Object.assign(new Error("Unauthorized"), { status: 401 });
    expect(unavailable(denied)).toBe(denied);
  });
});

describe("libsqlSettings: the remote store's environment", () => {
  const URL = "https://db.example.com/agentplane/";

  test("no URL: the file store", () => {
    expect(libsqlSettings({ AGENTPLANE_DB: "/var/lib/agentplane/agentplane.db" }, false)).toBeNull();
    expect(libsqlSettings({}, true)).toBeNull();
  });

  test("the URL and the token", () => {
    expect(libsqlSettings({ AGENTPLANE_DB_URL: URL, AGENTPLANE_DB_TOKEN: "t" }, false)).toEqual({ url: URL, authToken: "t" });
    expect(libsqlSettings({ AGENTPLANE_DB_URL: "http://localhost:7775/app/" }, true)).toEqual({ url: "http://localhost:7775/app/" });
  });

  test("refused: both stores, a token with no URL, no token outside dev sign-in, a bad URL", () => {
    for (const name of ["AGENTPLANE_DB", "AGENTPLANE_LEGACY_DB", "AGENTPLANE_REPLICA_ACCOUNT", "AGENTPLANE_REPLICA_CONTAINER", "AGENTPLANE_REPLICA_PATH"]) {
      expect(libsqlSettings({ AGENTPLANE_DB_URL: URL, AGENTPLANE_DB_TOKEN: "t", [name]: "x" }, false)).toContain(name);
    }
    expect(libsqlSettings({ AGENTPLANE_DB_TOKEN: "t" }, false)).toContain("without AGENTPLANE_DB_URL");
    expect(libsqlSettings({ AGENTPLANE_DB_URL: URL }, false)).toContain("AGENTPLANE_DB_TOKEN must be set");
    for (const url of ["ftp://db.example.com/x/", "https://u:p@db.example.com/x/", "https://db.example.com/x/?a=1", "https://db.example.com/x/#f", "https://db.example.com/x", "not a url"]) {
      expect(typeof libsqlSettings({ AGENTPLANE_DB_URL: url, AGENTPLANE_DB_TOKEN: "t" }, false)).toBe("string");
    }
  });
});
