import { describe, expect, test } from "bun:test";
import { createApi } from "../src/api.ts";
import { devAuthenticator } from "../src/auth.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { testStores } from "./test-db.ts";
import { Waker, wakeSettings } from "../src/wake.ts";
import { EXAMPLE } from "./helpers.ts";

const SAND = "https://sand.example";
const SWITCHBOARD = "https://switchboard.example";

function setup(options: { turn?: () => boolean } = {}) {
  let now = 1_000_000;
  const calls: string[] = [];
  const lines: string[] = [];
  const waker = new Waker({
    targets: [
      { name: "sand", url: SAND },
      { name: "switchboard", url: `${SWITCHBOARD}/` },
    ],
    now: () => now,
    fetch: async (url) => {
      calls.push(url);
      return new Response("{}", { status: 200 });
    },
    log: (line) => lines.push(line),
    turnActive: options.turn,
  });
  const advance = (seconds: number) => {
    now += seconds * 1000;
  };
  const settle = () => waker.settled();
  return { waker, calls, lines, advance, settle };
}

describe("Waker", () => {
  test("the first activity after a quiet time pings both /healthz at once", async () => {
    const { waker, calls, lines, settle } = setup();
    waker.activity();
    await settle();
    expect(calls).toEqual([`${SAND}/healthz`, `${SWITCHBOARD}/healthz`]);
    expect(lines).toEqual([expect.stringMatching(/^agentplane: wake \(activity\): sand 200 in \d+ ms, switchboard 200 in \d+ ms$/)]);
  });

  test("more activity within the interval sends no new round", async () => {
    const { waker, calls, advance, settle } = setup();
    waker.activity();
    await settle();
    advance(60);
    waker.activity();
    advance(100);
    waker.activity();
    await settle();
    expect(calls.length).toBe(2);
    advance(100); // 260 s after the first round: quiet, so a new round
    waker.activity();
    await settle();
    expect(calls.length).toBe(4);
  });

  test("no activity: the keepalive sends nothing", async () => {
    const { waker, calls } = setup();
    for (let i = 0; i < 5; i++) expect(await waker.tick()).toBeNull();
    expect(calls).toEqual([]);
  });

  test("keepalive while active, and it stops after the idle window", async () => {
    const { waker, calls, advance, settle } = setup();
    waker.activity();
    await settle();
    expect(calls.length).toBe(2);
    advance(240);
    expect(await waker.tick()).not.toBeNull();
    advance(240); // 480 s after the activity
    expect(await waker.tick()).not.toBeNull();
    expect(calls.length).toBe(6);
    advance(240); // 720 s: idle
    expect(await waker.tick()).toBeNull();
    advance(240);
    expect(await waker.tick()).toBeNull();
    expect(calls.length).toBe(6);
  });

  test("a running turn counts as activity", async () => {
    let running = true;
    const { waker, calls, advance } = setup({ turn: () => running });
    advance(240);
    expect(await waker.tick()).not.toBeNull();
    advance(240 * 5);
    expect(await waker.tick()).not.toBeNull();
    expect(calls.length).toBe(4);
    running = false;
    advance(240); // the turn ended 240 s ago: still in the idle window
    expect(await waker.tick()).not.toBeNull();
    advance(240 * 2);
    expect(await waker.tick()).toBeNull();
    expect(calls.length).toBe(6);
  });

  test("the start round, and a failed ping is logged and not thrown", async () => {
    const lines: string[] = [];
    const waker = new Waker({
      targets: [{ name: "sand", url: SAND }],
      fetch: async () => {
        throw new Error("connection refused");
      },
      log: (line) => lines.push(line),
    });
    const results = await waker.round("start");
    expect(results).toEqual([{ name: "sand", status: null, ms: expect.any(Number), error: "connection refused" }]);
    expect(lines[0]).toMatch(/^agentplane: wake \(start\): sand connection refused in \d+ ms$/);
  });

  test("a round in flight is not sent twice", async () => {
    let release = () => {};
    let count = 0;
    const waker = new Waker({
      targets: [{ name: "sand", url: SAND }],
      fetch: () => {
        count++;
        return new Promise((resolve) => (release = () => resolve(new Response(null, { status: 200 }))));
      },
      log: () => {},
    });
    const first = waker.round("start");
    const second = waker.round("keepalive");
    release();
    await Promise.all([first, second]);
    expect(count).toBe(1);
  });
});

describe("wakeSettings", () => {
  test("the targets are only the configured URLs", () => {
    expect(wakeSettings({})).toBeNull();
    expect(wakeSettings({ AGENTPLANE_SAND_URL: SAND, AGENTPLANE_SWITCHBOARD_URL: SWITCHBOARD })).toEqual({
      targets: [
        { name: "sand", url: SAND },
        { name: "switchboard", url: SWITCHBOARD },
      ],
      intervalMs: 240_000,
      idleMs: 600_000,
      timeoutMs: 60_000,
      turnMs: 1_800_000,
    });
    expect(wakeSettings({ AGENTPLANE_SWITCHBOARD_URL: SWITCHBOARD, AGENTPLANE_WAKE_INTERVAL_SECONDS: "30" })).toMatchObject({
      targets: [{ name: "switchboard", url: SWITCHBOARD }],
      intervalMs: 30_000,
    });
    expect(wakeSettings({ AGENTPLANE_FAKE_SAND: "1", AGENTPLANE_SAND_URL: SAND })).toBeNull();
  });

  test("AGENTPLANE_WAKE=off, and bad values", () => {
    expect(wakeSettings({ AGENTPLANE_WAKE: "off", AGENTPLANE_SAND_URL: SAND })).toBeNull();
    expect(wakeSettings({ AGENTPLANE_SAND_URL: SAND, AGENTPLANE_WAKE_IDLE_SECONDS: "-1" })).toBeTypeOf("string");
    expect(wakeSettings({ AGENTPLANE_SWITCHBOARD_URL: "ftp://x" })).toBeTypeOf("string");
  });
});

describe("activity from the API", () => {
  const { registry } = loadRegistry(EXAMPLE);
  const seen: string[] = [];
  const api = createApi({ registry: () => registry, authenticate: devAuthenticator(), version: "t", onActivity: (caller) => seen.push(caller.principal) });
  const person = { "x-agentplane-principal": "user:11111111-1111-1111-1111-111111111111" };

  test("only a person's authenticated request is activity", async () => {
    await api(new Request("http://x/healthz"));
    await api(new Request("http://x/v1/version"));
    await api(new Request("http://x/v1/me")); // no caller: 401
    await api(new Request("http://x/v1/me", { headers: { "x-agentplane-principal": "agent:lab-scheduler", "x-agentplane-chain": "user:11111111-1111-1111-1111-111111111111" } }));
    expect(seen).toEqual([]);
    expect((await api(new Request("http://x/v1/me", { headers: person }))).status).toBe(200);
    expect(seen).toEqual([person["x-agentplane-principal"]]);
  });
});

describe("ConversationStore.hasRunningTurn", () => {
  test("a working conversation with recent activity", async () => {
    let now = new Date("2026-01-01T00:00:00Z");
    const store = (await testStores(() => now)).conversations;
    expect(await store.hasRunningTurn(1_800_000)).toBe(false);
    const conversation = await store.create({
      kind: "chat",
      agentId: "a",
      team: "t",
      persona: null,
      environment: "dev",
      visibility: "private",
      title: "x",
      createdBy: "user:1",
      clientRequestId: "r",
      sandSandboxId: "sb",
      sandSessionId: "s",
    });
    await store.recordInput({ conversationId: conversation.id, actor: "user:1", clientRequestId: "c", sandPromptId: "p" });
    expect(await store.hasRunningTurn(1_800_000)).toBe(true);
    now = new Date("2026-01-01T00:31:00Z");
    expect(await store.hasRunningTurn(1_800_000)).toBe(false);
    now = new Date("2026-01-01T00:01:00Z");
    await store.setState(conversation.id, { status: "idle" });
    expect(await store.hasRunningTurn(1_800_000)).toBe(false);
  });
});
