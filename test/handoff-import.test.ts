import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Handoff, type Lock, type Replica, type Replication } from "@agentplane/handoff";
import { importLegacyReplica } from "../src/handoff.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder() {
  const path = mkdtempSync(join(tmpdir(), "agentplane-import-"));
  folders.push(path);
  return path;
}

function testLock(): Lock {
  let handover: number | null = null;
  return {
    async acquire() { return true; },
    async renew() {},
    async release() {},
    async nextEpoch() { return 1; },
    async request() {},
    async requests() { return ""; },
    async handover() { return handover; },
    async recordHandover(epoch) { handover = epoch > 0 ? epoch : null; },
  };
}

test("the first writer imports a valid legacy file before replication", async () => {
  const root = folder();
  const legacy = join(root, "legacy.db");
  const local = join(root, "local", "agentplane.db");
  mkdirSync(join(root, "local"), { recursive: true });
  const old = new Database(legacy, { create: true });
  old.exec("PRAGMA journal_mode = DELETE; CREATE TABLE conversations (id TEXT PRIMARY KEY); INSERT INTO conversations VALUES ('legacy-row')");
  old.close();

  const order: string[] = [];
  let replicaExists = false;
  const replica: Replica<Database> = {
    async exists() { return replicaExists; },
    async openReader() { return new Database(":memory:"); },
    async restore(path) {
      order.push("restore");
      rmSync(path, { force: true });
    },
    replicate(path): Replication {
      order.push("replicate");
      replicaExists = true;
      const exited = Promise.withResolvers<number>();
      return {
        exited: exited.promise,
        async stop() { order.push("last-sync"); exited.resolve(0); },
        kill() { exited.resolve(1); },
      };
    },
  };
  const wrapped = importLegacyReplica(replica, legacy, (message) => order.push(message.startsWith("imported") ? "import" : message));
  const handoff = new Handoff<Database>({
    lock: testLock(),
    replica: wrapped,
    path: local,
    openWriter(path) {
      order.push("open-writer");
      const db = new Database(path, { create: true, strict: true });
      db.exec("PRAGMA journal_mode = WAL");
      return db;
    },
  });
  const { promise, resolve } = Promise.withResolvers<void>();
  handoff.onWriter(resolve);
  await handoff.start();
  await promise;
  try {
    expect(handoff.read().query("SELECT id FROM conversations").get()).toEqual({ id: "legacy-row" });
    expect(order).toEqual(["restore", "import", "open-writer", "replicate"]);
  } finally {
    await handoff.close();
  }
  expect(order.at(-1)).toBe("last-sync");

  const verified = new Database(local, { readonly: true });
  try {
    expect(verified.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  } finally {
    verified.close();
  }
});
