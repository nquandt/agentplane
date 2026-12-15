import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CONFORMANCE_SERVICE, CONFORMANCE_SUITE_REGISTRY, conformanceRegistry } from "../scripts/conformance-registry.ts";
import { createApi, type Api } from "../src/api.ts";
import { devAuthenticator } from "../src/auth.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { conformanceOutputs, fakeRunAgent } from "../src/runs/fake-agent.ts";
import type { RunStore } from "../src/runs/store.ts";
import { testStores } from "./test-db.ts";
import { FakeSand } from "../src/sand.ts";
import { ConversationStore } from "../src/store.ts";
import { CONFORMANCE_INPUT_SCHEMA, CONFORMANCE_OUTPUT_SCHEMA } from "../vendor/footing/agent-run-contract/src/conformance.ts";

const folder = conformanceRegistry();
const { registry, problems } = loadRegistry(folder);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const SAND = "service:00000000-0000-0000-0000-0000000005a0";
const SUITE = { "x-agentplane-principal": CONFORMANCE_SERVICE, "x-agentplane-roles": "AgentPlane.Invoke" };
const INPUT = { numbers: [3, 4, 5, 7] };

let sand: FakeSand;
let runs: RunStore;
let api: Api;
let ids: number;

async function setup(tools: boolean) {
  const stores = await testStores();
  runs = stores.runs;
  ids = 0;
  const agent = fakeRunAgent({ registry: () => registry, store: () => runs, tools: () => (tools ? { caller: SAND } : undefined), api: () => api });
  sand = new FakeSand({ manual: true, hold: agent.hold, answer: async (prompt) => (await agent.answer(prompt)) ?? null });
  api = createApi({
    registry: () => registry,
    authenticate: devAuthenticator(),
    conversations: { store: stores.conversations, sand, environment: "dev" },
    runs: {
      store: runs,
      now: () => new Date("2026-12-09T10:00:00.000Z"),
      newId: () => `run_${++ids}`,
      ...(tools ? { tools: { gateway: "agentplane-runs", caller: SAND } } : {}),
    },
  });
}
beforeEach(async () => await setup(true));
// The background cleanups end in the test that started them: the next test may share the database (test-db.ts).
afterEach(async () => await api.settleRuns());

async function call(method: string, path: string, body?: unknown, key = "key-1") {
  const headers: Record<string, string> = { ...SUITE, "idempotency-key": key };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await api(new Request(`http://local${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: response.status, body: (await response.json()) as any };
}
const start = (metadata: Record<string, string>, key = "key-1") => call("POST", "/v1/runs", { agent: "conformance", persona: "sum", input: INPUT, metadata }, key);
const sessionOf = async (id: string) => (await runs.get(id))!.sessionId!;

describe("the suite's registry", () => {
  test("loads with no errors, and its schemas are the suite's", () => {
    expect(problems.filter((problem) => problem.severity === "error")).toEqual([]);
    const sum = join(CONFORMANCE_SUITE_REGISTRY, "agents", "conformance", "sum");
    expect(JSON.parse(readFileSync(join(sum, "input.schema.json"), "utf8"))).toEqual(CONFORMANCE_INPUT_SCHEMA);
    expect(JSON.parse(readFileSync(join(sum, "output.schema.json"), "utf8"))).toEqual(CONFORMANCE_OUTPUT_SCHEMA);
  });
});

describe("the fake Sand's run agent", () => {
  test("the conformance agent adds the numbers", () => {
    expect(conformanceOutputs(INPUT)).toEqual({ sum: 19, explanation: "I added the 4 numbers of the input: 19." });
  });

  test("it sets the outputs through the output tools, and the run succeeds", async () => {
    const created = await start({ scenario: "typed-run" });
    expect(created.status).toBe(202);
    expect((await runs.get("run_1"))!.outputs ?? {}).toEqual({});
    await sand.finish((await sessionOf("run_1")));
    // The outputs came through the tools, before anything read the run.
    expect((await runs.get("run_1"))!.outputs).toEqual(conformanceOutputs(INPUT));
    const { body } = await call("GET", "/v1/runs/run_1");
    expect(body).toMatchObject({ status: "succeeded", outputs: { sum: 19 }, missing: [], invalid: [], result: { output: { sum: 19 } } });
    const items = [...sand.sessions.get((await sessionOf("run_1")))!.items.values()].map((entry) => entry.item as { kind: string; text?: string });
    expect(items.at(-1)).toEqual(expect.objectContaining({ kind: "assistant_message", text: "Done: the outputs are set (a fake answer)." }));
  });

  test("without the output tools it gives the outputs as its last message", async () => {
    await setup(false);
    await start({ scenario: "typed-run" });
    await sand.finish((await sessionOf("run_1")));
    const { body } = await call("GET", "/v1/runs/run_1");
    expect(body).toMatchObject({ status: "succeeded", result: { output: conformanceOutputs(INPUT) } });
  });

  test("a cancel run is held until it is cancelled", async () => {
    // Not manual: a turn that is not held would end on a timer.
    const agent = fakeRunAgent({ registry: () => registry, store: () => runs, tools: () => ({ caller: SAND }), api: () => api });
    sand = new FakeSand({ delayMs: 60_000, hold: agent.hold, answer: async (prompt) => (await agent.answer(prompt)) ?? null });
    api = createApi({
      registry: () => registry,
      authenticate: devAuthenticator(),
      conversations: { store: new ConversationStore(), sand, environment: "dev" },
      runs: { store: runs, newId: () => `run_${++ids}`, tools: { gateway: "agentplane-runs", caller: SAND } },
    });
    await start({ scenario: "cancel" });
    const prompt = sand.sessions.get((await sessionOf("run_1")))!.prompts[0]!;
    expect(prompt.status).toBe("processing");
    expect(prompt.timer).toBeUndefined();
    const cancelled = await call("POST", "/v1/runs/run_1/cancel");
    expect(cancelled.status).toBe(202);
    const { body } = await call("GET", "/v1/runs/run_1");
    expect(body).toMatchObject({ status: "cancelled", error: { code: "cancelled" }, result: null });
    expect(prompt.final).toBe("canceled");
  });

  test("other scenarios and other agents are not held", () => {
    const agent = fakeRunAgent({ registry: () => registry, store: () => runs, tools: () => undefined, api: () => api });
    const view = (labels: Record<string, string>) => ({ content: "", actor: "x", actorName: null, promptId: "p", sessionId: "s", labels });
    const run = { "agentplane.kind": "run", "agentplane.agent": "conformance", "agentplane.persona": "sum" };
    expect(agent.hold(view({ ...run, "agentplane.meta.scenario": "cancel" }))).toBe(true);
    expect(agent.hold(view({ ...run, "agentplane.meta.scenario": "typed-run" }))).toBe(false);
    expect(agent.hold(view({ ...run, "agentplane.agent": "footing", "agentplane.meta.scenario": "cancel" }))).toBe(false);
  });
});
