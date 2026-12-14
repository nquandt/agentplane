import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { replicaUrl, type Handoff } from "@agentplane/handoff";
import { openReplicatedDatabase, type ReplicatedDatabase } from "../src/handoff.ts";

const account = process.env.AGENTPLANE_TEST_ACCOUNT ?? "";
const container = process.env.AGENTPLANE_TEST_CONTAINER ?? "";
const prefix = process.env.AGENTPLANE_TEST_PREFIX ?? "";
const endpoint = process.env.AGENTPLANE_TEST_ENDPOINT;
const enabled = process.env.AGENTPLANE_TEST_LITESTREAM === "1" && account !== "" && container !== "" && prefix !== "" && process.platform !== "win32";
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function waitForWriter(handoff: Handoff<Database>): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  let unsubscribe = () => {};
  unsubscribe = handoff.onWriter(() => {
    unsubscribe();
    resolve();
  });
  if (handoff.role === "writer") {
    unsubscribe();
    resolve();
  }
  await promise;
}

test.skipIf(!enabled)("the store restores a synced writer and records a handover with Litestream 0.5.18", async () => {
  const root = mkdtempSync(join(tmpdir(), "agentplane-litestream-"));
  folders.push(root);
  const replica = {
    account,
    container,
    path: prefix,
    ...(endpoint ? { endpoint } : {}),
    syncInterval: "1s",
  };
  process.env.LITESTREAM_REPLICA_URL = replicaUrl(replica);
  const logs: string[] = [];
  const opened: ReplicatedDatabase[] = [];
  const initialize = (db: Database) => db.exec("CREATE TABLE IF NOT EXISTS handoff_test (value TEXT NOT NULL)");
  const make = async (id: string) => {
    const database = await openReplicatedDatabase({
      ...replica,
      databasePath: join(root, id, "agentplane.db"),
      initialize,
      log: (message) => logs.push(message),
      handoffOptions: { retryMs: 100, checkMs: 100 },
    });
    opened.push(database);
    await waitForWriter(database.handoff);
    return database;
  };
  try {
    const first = await make("first");
    first.db.query("INSERT INTO handoff_test (value) VALUES (?)").run("synced row");
    await first.handoff.close();

    const second = await make("second");
    expect(second.db.query<{ value: string }, []>("SELECT value FROM handoff_test ORDER BY rowid").all()).toEqual([{ value: "synced row" }]);
    expect(second.db.query<{ epoch: number }, []>("SELECT epoch FROM handoff_position WHERE id = 1").get()?.epoch).toBeGreaterThan(0);
    expect(logs.some((line) => line.includes("recorded the handover"))).toBe(true);
    await second.handoff.close();
  } finally {
    for (const database of opened.reverse()) await database.handoff.close();
  }
});
