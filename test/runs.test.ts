import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createApi, type Api } from "../src/api.ts";
import { devAuthenticator } from "../src/auth.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { MAX_CLEANUP_ATTEMPTS, parseOutput } from "../src/runs/engine.ts";
import { RunStore } from "../src/runs/store.ts";
import { FakeSand, SandError } from "../src/sand.ts";
import { cachedTokens, MAX_ATTEMPTS, parseWebhookCallers, RETRY_SECONDS, TOKEN_RENEW_MS, verify, type WebhookCaller } from "../src/runs/webhooks.ts";
import { ConversationStore } from "../src/store.ts";
import { EXAMPLE, LAB_MAINTAINERS, LAB_SPONSOR } from "./helpers.ts";
import { testStores } from "./test-db.ts";

const { registry } = loadRegistry(EXAMPLE);
const FOOTING = "service:00000000-0000-0000-0000-00000000f001";
const OTHER_SERVICE = "service:00000000-0000-0000-0000-00000000f002";

interface As {
  principal: string;
  groups?: string[];
  roles?: string[];
}
const footing: As = { principal: FOOTING, roles: ["AgentPlane.Invoke"] };
const other: As = { principal: OTHER_SERVICE, roles: ["AgentPlane.Invoke"] };
const engineer: As = { principal: "user:22222222-2222-2222-2222-222222222222", groups: [LAB_MAINTAINERS] };
const sponsor: As = { principal: `user:${LAB_SPONSOR}` };
const auditor: As = { principal: "user:33333333-3333-3333-3333-333333333333", roles: ["AgentPlane.Auditor"] };

const INPUT = { rulePackId: "baseline", repoUrl: "https://github.com/acme/widgets" };
const OUTPUT = { commit: "abc1234", results: [{ ruleId: "readme", verdict: "pass", evidence: "README.md is there" }], summary: "1 of 1 rules pass." };

let clock: Date;
let sand: FakeSand;
let runs: RunStore;
let api: Api;
/** The webhook calls that the fake fetch got, and the statuses it answers with (200 when the list is empty). */
let posted: { url: string; headers: Headers; body: string }[];
let answers: number[];
const SECRET = "whsec_" + Buffer.from("a test secret of 32 bytes, fixed").toString("base64");
const HOOK = "https://hooks.footing.example/agentplane";
let ids: number;
const AUDIENCE = "api://00000000-0000-0000-0000-0000000f0071";
/** The registered webhook callers (a test may change them after a run is made). */
let hookCallers: Map<string, WebhookCaller>;
/** The audiences that the token source was asked for, and the failure it gives (null: a token). */
let tokenAsks: string[];
let tokenFailure: string | null;
let logged: string[];

const SAND = "service:00000000-0000-0000-0000-0000000005a0";
const sandGateway: As = { principal: SAND, roles: ["AgentPlane.Invoke"] };

async function setup(options: { sessionLimits?: boolean; tools?: boolean; webhooks?: boolean; cleanup?: "delete" | "keep"; sandFeatures?: readonly string[] } = {}) {
  clock = new Date("2026-12-09T10:00:00.000Z");
  sand = new FakeSand({ manual: true, features: options.sandFeatures });
  const stores = await testStores();
  runs = stores.runs;
  ids = 0;
  posted = [];
  answers = [];
  hookCallers = new Map([[FOOTING, { hosts: ["hooks.footing.example"], audience: AUDIENCE, secret: SECRET }]]);
  tokenAsks = [];
  tokenFailure = null;
  logged = [];
  const token = async (audience: string) => {
    tokenAsks.push(audience);
    if (tokenFailure) throw new Error(tokenFailure);
    return `token-of-${audience}`;
  };
  const fakeFetch = async (url: string, init: RequestInit) => {
    posted.push({ url, headers: new Headers(init.headers), body: String(init.body) });
    return new Response(null, { status: answers.shift() ?? 200 });
  };
  api = createApi({
    registry: () => registry,
    authenticate: devAuthenticator(),
    conversations: { store: stores.conversations, sand, environment: "dev" },
    runs: {
      store: runs,
      now: () => clock,
      sessionLimits: options.sessionLimits,
      ...(options.cleanup ? { sandboxCleanup: options.cleanup } : {}),
      log: (line: string) => logged.push(line),
      newId: () => `run_${++ids}`,
      ...(options.tools ? { tools: { gateway: "agentplane", caller: SAND } } : {}),
      ...(options.webhooks ? { webhooks: { callers: hookCallers, token, fetch: fakeFetch, log: (line: string) => logged.push(line) } } : {}),
    },
  });
}
beforeEach(async () => await setup());
// The background cleanups end in the test that started them: the next test may share the database (test-db.ts).
afterEach(async () => await api.settleRuns());

async function call(method: string, path: string, as: As | null, body?: unknown, headers: Record<string, string> = {}) {
  const all: Record<string, string> = { ...headers };
  if (as) {
    all["x-agentplane-principal"] = as.principal;
    if (as.groups) all["x-agentplane-groups"] = as.groups.join(",");
    if (as.roles) all["x-agentplane-roles"] = as.roles.join(",");
  }
  if (body !== undefined) all["content-type"] = "application/json";
  const response = await api(new Request(`http://local${path}`, { method, headers: all, body: body === undefined ? undefined : JSON.stringify(body) }));
  const raw = await response.text();
  return { status: response.status, headers: response.headers, body: (raw ? JSON.parse(raw) : null) as any };
}

const start = (body: unknown, as: As = footing, key = "key-1") => call("POST", "/v1/runs", as, body, { "idempotency-key": key });
const sessionOf = async (id: string) => (await runs.get(id))!.sessionId!;
const fakeSession = async (id: string) => sand.sessions.get(await sessionOf(id))!;

describe("agents for a service", () => {
  test("a service sees the agents with run personas that name it", async () => {
    const { status, body } = await call("GET", "/v1/agents", footing);
    expect(status).toBe(200);
    expect(body.agents.map((a: any) => a.id)).toEqual(["footing"]);
    const agent = body.agents[0];
    expect(agent.personas).toEqual([
      { id: "reader", kind: "run", description: expect.any(String), default: true },
      { id: "author", kind: "run", description: expect.any(String) },
    ]);
    expect(agent.features).toContain("input.schema");
    expect(agent.limits).toEqual({ timeoutSeconds: 600, maxTurns: 60, hints: 3 });
    expect((await call("GET", "/v1/agents", other)).body.agents).toEqual([]);
  });

  test("a run persona gives its schemas", async () => {
    const { status, body } = await call("GET", "/v1/agents/footing/personas/reader", footing);
    expect(status).toBe(200);
    expect(body.inputSchema.required).toEqual(["rulePackId", "repoUrl"]);
    expect(body.outputSchema.required).toEqual(["commit", "results", "summary"]);
  });

  test("a service cannot use the other paths", async () => {
    const { status, body } = await call("GET", "/v1/directory", footing);
    expect(status).toBe(403);
    expect(body.error.code).toBe("service_not_allowed");
  });

  test("a service without the role is refused", async () => {
    const { status } = await call("GET", "/v1/agents", { principal: FOOTING });
    expect(status).toBe(401);
  });

  test("a person's agent list tags the persona kinds", async () => {
    const { body } = await call("GET", "/v1/agents", engineer);
    const agent = body.agents.find((a: any) => a.id === "footing");
    expect(agent.personas.map((p: any) => p.kind)).toEqual(["run", "run"]);
  });
});

describe("POST /v1/runs", () => {
  test("starts a run on Sand", async () => {
    const { status, headers, body } = await start({ agent: "footing", input: INPUT, correlationId: "c-1", metadata: { scenario: "smoke" }, requestedBy: "user:44444444-4444-4444-4444-444444444444" });
    expect(status).toBe(202);
    expect(headers.get("location")).toBe("/v1/runs/run_1");
    expect(headers.get("retry-after")).toBe("2");
    expect(body).toMatchObject({ id: "run_1", agent: "footing", persona: "reader", status: "running", correlationId: "c-1", metadata: { scenario: "smoke" }, input: INPUT });
    expect(body.deadlineAt).toBe("2026-12-09T10:10:00.000Z");
    const session = (await fakeSession("run_1"));
    expect(session.identity).toBe("footing-dev");
    expect(session.labels).toEqual({
      "agentplane.agent": "footing",
      "agentplane.kind": "run",
      "agentplane.persona": "reader",
      "agentplane.run": "run_1",
      "agentplane.correlation-id": "c-1",
      "agentplane.meta.scenario": "smoke",
    });
    expect(session.instructions).toContain("Grade each rule of the pack");
    expect(session.instructions).toContain("## Output");
    expect(session.mcp).toBeUndefined();
    expect(session.limits).toBeUndefined();
    // The reader is read-only by the session's policy (R-15), always sent for a run.
    expect(session.policy).toEqual({ git: "read", pullRequest: "none" });
    expect(session.prompts[0]!.content).toContain('"repoUrl": "https://github.com/acme/widgets"');
  });

  test("the run view names its Sand session, with a link to Sand's web app when it is configured", async () => {
    const { body } = await start({ agent: "footing", input: INPUT });
    expect(body.session).toEqual({ id: (await sessionOf("run_1")), url: null });
    await setup();
    api = createApi({
      registry: () => registry,
      authenticate: devAuthenticator(),
      conversations: { store: new ConversationStore(), sand, environment: "dev" },
      runs: { store: runs, now: () => clock, newId: () => `run_${++ids}`, sandWebUrl: "https://sand.example.com/app/" },
    });
    const linked = await start({ agent: "footing", input: INPUT });
    expect(linked.body.session).toEqual({ id: (await sessionOf("run_1")), url: `https://sand.example.com/app/s/${(await sessionOf("run_1"))}` });
  });

  test("the author persona gets only its enforced MCP tools", async () => {
    await start({ agent: "footing", persona: "author", input: { rulePackId: "b", ruleId: "readme", repoUrl: "https://github.com/acme/widgets" } });
    expect((await fakeSession("run_1")).mcp).toEqual({ servers: { default: { gateway: "default", tools: ["github__*"], enforce: true } } });
    expect((await fakeSession("run_1")).policy).toEqual({ git: "push-branch", branchPrefix: "agent/footing/", pullRequest: "draft" });
  });

  test("an MCP persona is refused when Sand does not advertise enforcement", async () => {
    await setup({ sandFeatures: [] });
    const refused = await start({ agent: "footing", persona: "author", input: { rulePackId: "b", ruleId: "readme", repoUrl: "https://github.com/acme/widgets" } });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: "unsupported_feature" });
    expect(refused.body.detail).toContain("mcp-tool-enforcement");
    expect((await runs.active())).toEqual([]);
    expect(sand.sessions.size).toBe(0);

    expect((await start({ agent: "footing", input: INPUT }, footing, "reader-key")).status).toBe(202);
  });

  test("the limits are capped by the persona, and go to Sand with S5", async () => {
    await setup({ sessionLimits: true });
    const { body } = await start({ agent: "footing", input: INPUT, limits: { timeoutSeconds: 5000, maxTurns: 10 } });
    expect(body.limits).toEqual({ timeoutSeconds: 600, maxTurns: 10 });
    expect((await fakeSession("run_1")).limits).toEqual({ timeoutSeconds: 600, maxTurns: 10 });
  });

  test("errors are problem+json", async () => {
    const response = await api(new Request("http://local/v1/runs", { method: "POST", headers: { "x-agentplane-principal": FOOTING, "x-agentplane-roles": "AgentPlane.Invoke", "content-type": "application/json" }, body: "{}" }));
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toBe("application/problem+json");
    expect(await response.json()).toMatchObject({ status: 400, code: "invalid_request" });
  });

  test("the input is checked against the input schema", async () => {
    const { status, body } = await start({ agent: "footing", input: { rulePackId: "baseline", extra: 1 } });
    expect(status).toBe(400);
    expect(body.code).toBe("invalid_input");
    expect(body.errors).toEqual(['/: missing "repoUrl"', '/: unexpected property "extra"']);
    expect((await start({ agent: "footing" }, footing, "key-2")).body.code).toBe("invalid_input");
  });

  test("refusals", async () => {
    expect((await start({ agent: "nobody", input: {} })).body.code).toBe("unknown_agent");
    expect((await start({ agent: "lab", input: {} }, engineer)).body.code).toBe("unknown_agent");
    expect((await start({ agent: "footing", input: INPUT }, other)).body).toMatchObject({ status: 403, code: "forbidden" });
    expect((await start({ agent: "footing", persona: "judge", input: INPUT })).body.code).toBe("invalid_request");
    expect((await start({ agent: "footing", prompt: "grade it", input: INPUT })).body.code).toBe("invalid_request");
    expect((await start({ agent: "footing", input: INPUT, workspace: {} })).body.code).toBe("unsupported_feature");
    expect((await start({ agent: "footing", input: INPUT, output: { schema: {} } })).body.code).toBe("unsupported_feature");
    expect((await start({ agent: "footing", input: INPUT, identity: { mode: "team" } })).body.code).toBe("unsupported_feature");
    expect((await start({ agent: "footing", input: INPUT, identity: { mode: "on-behalf-of" } })).body.code).toBe("invalid_request");
    expect((await start({ agent: "footing", input: INPUT, model: { provider: "openai", name: "gpt-x" } })).body.code).toBe("model_not_allowed");
    expect((await call("POST", "/v1/runs", footing, { agent: "footing", input: INPUT })).body.code).toBe("invalid_request");
    expect((await runs.active())).toEqual([]);
  });

  test("the same key gives the same run; another request with it is a conflict", async () => {
    const first = await start({ agent: "footing", input: INPUT });
    const again = await start({ agent: "footing", input: INPUT });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    const conflict = await start({ agent: "footing", input: { ...INPUT, branch: "dev" } });
    expect(conflict.body).toMatchObject({ status: 409, code: "idempotency_conflict" });
    // Keys are for each caller.
    const theirs = await start({ agent: "footing", input: INPUT }, engineer);
    expect(theirs.status).toBe(202);
    expect(theirs.body.id).not.toBe(first.body.id);
  });

  test("without auth: 401 problem+json", async () => {
    const { status, body } = await call("POST", "/v1/runs", null, {});
    expect(status).toBe(401);
    expect(body.code).toBe("unauthorized");
  });
});

describe("the life of a run", () => {
  test("a service's run acts in Sand as its agent (Sand takes only user: or agent: actors); a person's as the person", async () => {
    await start({ agent: "footing", input: INPUT });
    const session = (await fakeSession("run_1"));
    const identity = (await runs.get("run_1"))!.identity;
    expect(session.events[0]).toMatchObject({ type: "session.created", actor: `agent:${identity}` });
    expect(session.prompts[0]).toMatchObject({ author: `agent:${identity}`, actorName: FOOTING });
    expect((await call("GET", "/v1/runs/run_1", footing)).body.status).toBe("running");
    const tester: As = { principal: "user:55555555-5555-5555-5555-555555555555", groups: ["00000000-0000-0000-0000-00000000b001"] };
    await start({ agent: "footing", input: INPUT }, tester, "key-2");
    expect((await fakeSession("run_2")).prompts[0]).toMatchObject({ author: tester.principal });
  });

  test("a valid last message is the output", async () => {
    await start({ agent: "footing", input: INPUT });
    sand.finish((await sessionOf("run_1")), "```json\n" + JSON.stringify(OUTPUT) + "\n```");
    const { status, headers, body } = await call("GET", "/v1/runs/run_1", footing);
    expect(status).toBe(200);
    expect(headers.get("retry-after")).toBeNull();
    expect(body).toMatchObject({ status: "succeeded", result: { output: OUTPUT, artifacts: [] }, error: null, finishedAt: clock.toISOString() });
    expect((await fakeSession("run_1")).archived).toBe(true);
  });

  test("message mode: hints name the problems, valid fields are kept, and the run fails after 3 hints with no progress", async () => {
    await start({ agent: "footing", input: INPUT });
    sand.finish((await sessionOf("run_1")), "All rules pass.");
    expect((await call("GET", "/v1/runs/run_1", footing)).body.status).toBe("running");
    expect((await fakeSession("run_1")).prompts[1]!.content).toContain("is not one JSON value");
    // Progress: one valid field. This hint does not count.
    sand.finish((await sessionOf("run_1")), JSON.stringify({ commit: "abc1234", summary: 5 }));
    const view = (await call("GET", "/v1/runs/run_1", footing)).body;
    expect(view).toMatchObject({ status: "running", outputs: { commit: "abc1234" }, missing: ["results", "summary"], invalid: [{ field: "summary", problems: ["/summary: expected string, got integer"] }] });
    expect((await fakeSession("run_1")).prompts[2]!.content).toContain("Still missing: results, summary.");
    for (let i = 0; i < 3; i++) {
      sand.finish((await sessionOf("run_1")), "{}");
      await call("GET", "/v1/runs/run_1", footing);
    }
    const { body } = await call("GET", "/v1/runs/run_1", footing);
    expect(body).toMatchObject({ status: "failed", result: null, error: { code: "output_invalid", retryable: true }, outputs: { commit: "abc1234" }, missing: ["results", "summary"] });
    expect(body.error.message).toContain("missing: results, summary");
    expect((await fakeSession("run_1")).prompts).toHaveLength(5);
  });

  test("a hint can fix the output", async () => {
    await start({ agent: "footing", input: INPUT });
    sand.finish((await sessionOf("run_1")), "{}");
    await call("GET", "/v1/runs/run_1", footing);
    sand.finish((await sessionOf("run_1")), JSON.stringify(OUTPUT));
    expect((await call("GET", "/v1/runs/run_1", footing)).body).toMatchObject({ status: "succeeded", outputs: OUTPUT, missing: [], invalid: [] });
  });

  test("nothing set after the hints is no_output", async () => {
    await start({ agent: "footing", input: INPUT });
    for (let i = 0; i < 4; i++) {
      sand.finish((await sessionOf("run_1")), "");
      await call("GET", "/v1/runs/run_1", footing);
    }
    expect((await call("GET", "/v1/runs/run_1", footing)).body).toMatchObject({ status: "failed", error: { code: "no_output" }, outputs: {} });
  });

  test("a failed turn resumes in the same session; after 2 resumes the run is provider_error", async () => {
    await start({ agent: "footing", input: INPUT });
    const session = (await sessionOf("run_1"));
    sand.finish(session, JSON.stringify({ commit: "abc1234" }));
    await call("GET", "/v1/runs/run_1", footing);
    sand.finish(session, null);
    const resumed = (await call("GET", "/v1/runs/run_1", footing)).body;
    expect(resumed).toMatchObject({ status: "running", resumes: 1, outputs: { commit: "abc1234" }, error: null });
    const prompt = (await fakeSession("run_1")).prompts.at(-1)!.content;
    expect(prompt).toContain("This run stopped (the fake turn failed) and resumes now.");
    expect(prompt).toContain('The outputs that are set (kept): {"commit":"abc1234"}');
    expect(prompt).toContain('"repoUrl": "https://github.com/acme/widgets"');
    expect((await sessionOf("run_1"))).toBe(session);
    sand.finish(session, null);
    await call("GET", "/v1/runs/run_1", footing);
    sand.finish(session, null);
    const { body } = await call("GET", "/v1/runs/run_1", footing);
    expect(body).toMatchObject({ status: "failed", resumes: 2, error: { code: "provider_error", message: "the fake turn failed (after 2 resumes)" }, outputs: { commit: "abc1234" } });
  });

  test("a resume can finish the run", async () => {
    await start({ agent: "footing", input: INPUT });
    sand.finish((await sessionOf("run_1")), null);
    await call("GET", "/v1/runs/run_1", footing);
    sand.finish((await sessionOf("run_1")), JSON.stringify(OUTPUT));
    expect((await call("GET", "/v1/runs/run_1", footing)).body).toMatchObject({ status: "succeeded", resumes: 1, result: { output: OUTPUT } });
  });

  test("a session that is gone resumes in a new session, with the same labels", async () => {
    await start({ agent: "footing", input: INPUT });
    const first = (await sessionOf("run_1"));
    sand.lose(first);
    const { body } = await call("GET", "/v1/runs/run_1", footing);
    expect(body).toMatchObject({ status: "running", resumes: 1 });
    expect((await sessionOf("run_1"))).not.toBe(first);
    expect((await fakeSession("run_1")).labels["agentplane.run"]).toBe("run_1");
    expect((await fakeSession("run_1")).prompts[0]!.content).toContain("the Sand session of the run is gone");
  });

  test("Sand activity is the heartbeat: no activity for 300 s stops the turn and resumes", async () => {
    await start({ agent: "footing", input: INPUT });
    const session = (await sessionOf("run_1"));
    clock = new Date(clock.getTime() + 200_000);
    sand.touch(session);
    await call("GET", "/v1/runs/run_1", footing);
    expect((await runs.get("run_1"))!.activityAt).toBe(clock.toISOString());
    clock = new Date(clock.getTime() + 299_000);
    expect((await call("GET", "/v1/runs/run_1", footing)).body).toMatchObject({ status: "running", resumes: 0 });
    clock = new Date(clock.getTime() + 1_000);
    const { body } = await call("GET", "/v1/runs/run_1", footing);
    expect(body).toMatchObject({ status: "running", resumes: 1 });
    const prompts = (await fakeSession("run_1")).prompts;
    expect(prompts[0]!.final).toBe("canceled");
    expect(prompts[1]!.content).toContain("no activity for 300 s");
  });

  test("the sweep moves runs on with no read", async () => {
    await start({ agent: "footing", input: INPUT });
    sand.finish((await sessionOf("run_1")), JSON.stringify(OUTPUT));
    await api.sweepRuns();
    expect((await runs.get("run_1"))!.status).toBe("succeeded");
  });

  test("an ended run states expiresAt, 7 days after its end", async () => {
    const { body } = await start({ agent: "footing", input: INPUT });
    expect(body.expiresAt).toBeNull();
    sand.finish((await sessionOf("run_1")), JSON.stringify(OUTPUT));
    const done = (await call("GET", "/v1/runs/run_1", footing)).body;
    expect(done.expiresAt).toBe("2026-12-16T10:00:00.000Z");
  });

  test("past the deadline the run is timed_out and the turn stops", async () => {
    await start({ agent: "footing", input: INPUT });
    clock = new Date(clock.getTime() + 600_000);
    const { body } = await call("GET", "/v1/runs/run_1", footing);
    expect(body).toMatchObject({ status: "timed_out", error: { code: "timeout" } });
    expect((await fakeSession("run_1")).prompts[0]!.final).toBe("canceled");
  });

  test("cancel stops the turn and is idempotent", async () => {
    await start({ agent: "footing", input: INPUT });
    const first = await call("POST", "/v1/runs/run_1/cancel", footing);
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ status: "cancelled", error: { code: "cancelled", retryable: false } });
    expect((await fakeSession("run_1")).prompts[0]!.final).toBe("canceled");
    const second = await call("POST", "/v1/runs/run_1/cancel", footing);
    expect(second.body.status).toBe("cancelled");
    expect((await call("GET", "/v1/runs/run_1", footing)).body.status).toBe("cancelled");
  });

  test("?wait returns when the run ends", async () => {
    await start({ agent: "footing", input: INPUT });
    const pending = call("GET", "/v1/runs/run_1?wait=20", footing);
    // The wait is in Sand's long poll now: end the turn.
    await Promise.resolve();
    await Promise.resolve();
    sand.finish((await sessionOf("run_1")), JSON.stringify(OUTPUT));
    expect((await pending).body.status).toBe("succeeded");
  });

  test("?wait is at most 25 s", async () => {
    await start({ agent: "footing", input: INPUT });
    expect((await call("GET", "/v1/runs/run_1?wait=26", footing)).body.code).toBe("invalid_request");
  });

  test("who can read a run", async () => {
    await start({ agent: "footing", input: INPUT });
    expect((await call("GET", "/v1/runs/run_1", other)).status).toBe(404);
    expect((await call("GET", "/v1/runs/run_1", engineer)).status).toBe(404);
    expect((await call("GET", "/v1/runs/run_1", sponsor)).status).toBe(200);
    expect((await call("GET", "/v1/runs/run_1", auditor)).status).toBe(200);
    expect((await call("GET", "/v1/runs/nope", footing)).body.code).toBe("not_found");
    expect((await call("GET", "/v1/runs/run_1/artifacts/diff", footing)).body.code).toBe("not_found");
  });

  test("a run waits in the queue while Sand is down, and starts at the next read", async () => {
    const createSession = sand.createSession.bind(sand);
    let down = true;
    sand.createSession = async (input) => {
      if (down) throw new (await import("../src/sand.ts")).SandError(503, "down");
      return createSession(input);
    };
    const { status, headers, body } = await start({ agent: "footing", input: INPUT });
    expect(status).toBe(202);
    expect(body.status).toBe("queued");
    expect(headers.get("retry-after")).toBe("5");
    down = false;
    expect((await call("GET", "/v1/runs/run_1", footing)).body.status).toBe("running");
  });
});

describe("output tools", () => {
  beforeEach(async () => await setup({ tools: true }));

  /** A call of the output tools as Sand's relay makes it: the session, and the owner of its sandbox. */
  async function mcp(run: string, method: string, params: Record<string, unknown> = {}, as: As = sandGateway, id = 1) {
    const headers: Record<string, string> = { "x-sand-session": (await sessionOf(run)), "x-sand-principal": (await runs.get(run))!.owner ?? `agent:${(await runs.get(run))!.identity}` };
    return call("POST", "/v1/run-tools/mcp", as, { jsonrpc: "2.0", id, method, params }, headers);
  }
  const set = (run: string, field: string, value: unknown) => mcp(run, "tools/call", { name: `set_${field}`, arguments: { value } });
  const text = (answer: { body: any }) => answer.body.result.content[0].text as string;

  test("the session gets the output tools, and the instructions name them", async () => {
    await start({ agent: "footing", input: INPUT });
    const session = (await fakeSession("run_1"));
    expect(session.mcp).toEqual({ servers: { "agentplane": { gateway: "agentplane", tools: ["*"] } } });
    expect(session.instructions).toContain("`set_commit` (required): The commit that was graded.");
    expect(session.instructions).not.toContain("your last message is the output");
  });

  test("MCP: initialize, then a setter for each field and get_outputs", async () => {
    await start({ agent: "footing", input: INPUT });
    const init = await mcp("run_1", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "sand", version: "1" } });
    expect(init.body.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
    const list = await mcp("run_1", "tools/list");
    expect(list.body.result.tools.map((tool: any) => tool.name)).toEqual(["set_commit", "set_results", "set_summary", "get_outputs"]);
    expect(list.body.result.tools[0].inputSchema).toEqual({ type: "object", properties: { value: { type: "string", minLength: 7, maxLength: 64, description: "The commit that was graded." } }, required: ["value"], additionalProperties: false });
  });

  test("a setter checks its value; setting again replaces; the run ends at the turn end when all is set", async () => {
    await start({ agent: "footing", input: INPUT });
    const bad = await set("run_1", "commit", "abc");
    expect(bad.body.result.isError).toBe(true);
    expect(text(bad)).toBe("set failed: /commit: shorter than 7 characters. Fix the value and call set_commit again.");
    let view = (await call("GET", "/v1/runs/run_1", footing)).body;
    expect(view).toMatchObject({ status: "running", outputs: {}, missing: ["commit", "results", "summary"], invalid: [{ field: "commit", problems: ["/commit: shorter than 7 characters"] }] });
    expect(text(await set("run_1", "commit", "0000000"))).toBe("set commit. still missing: results, summary.");
    expect(text(await set("run_1", "commit", OUTPUT.commit))).toBe("set commit. still missing: results, summary.");
    await set("run_1", "results", OUTPUT.results);
    expect(text(await set("run_1", "summary", OUTPUT.summary))).toBe("set summary. Every output is set and valid: end your turn when the work is done.");
    const got = await mcp("run_1", "tools/call", { name: "get_outputs", arguments: {} });
    expect(got.body.result.structuredContent).toEqual({ outputs: OUTPUT, missing: [], invalid: {} });
    sand.finish((await sessionOf("run_1")), "Done: 1 of 1 rules pass.");
    view = (await call("GET", "/v1/runs/run_1", footing)).body;
    expect(view).toMatchObject({ status: "succeeded", outputs: OUTPUT, missing: [], invalid: [], result: { output: OUTPUT } });
    // The run has ended: the outputs stay as they are.
    const late = await set("run_1", "summary", "changed");
    expect(late.body.result.isError).toBe(true);
    expect((await runs.get("run_1"))!.outputs!.summary).toBe(OUTPUT.summary);
  });

  test("hints count only with no progress; at the cap the run fails and keeps its partial outputs", async () => {
    await start({ agent: "footing", input: INPUT });
    sand.finish((await sessionOf("run_1")), "Working on it.");
    await call("GET", "/v1/runs/run_1", footing);
    const hint = (await fakeSession("run_1")).prompts[1]!.content;
    expect(hint).toContain("Still missing: commit, results, summary.");
    expect(hint).toContain("set_<field> tools");
    await set("run_1", "commit", OUTPUT.commit);
    sand.finish((await sessionOf("run_1")), "Set the commit.");
    await call("GET", "/v1/runs/run_1", footing);
    expect((await runs.get("run_1"))!.stuckHints).toBe(0);
    for (let i = 0; i < 3; i++) {
      sand.finish((await sessionOf("run_1")), "Still thinking.");
      await call("GET", "/v1/runs/run_1", footing);
    }
    const { body } = await call("GET", "/v1/runs/run_1", footing);
    expect(body).toMatchObject({ status: "failed", error: { code: "output_invalid" }, outputs: { commit: OUTPUT.commit }, missing: ["results", "summary"] });
    expect((await fakeSession("run_1")).prompts).toHaveLength(5);
  });

  test("only Sand's gateway calls the tools, for a session of a run", async () => {
    await start({ agent: "footing", input: INPUT });
    expect((await mcp("run_1", "tools/list", {}, footing)).status).toBe(403);
    const none = await call("POST", "/v1/run-tools/mcp", sandGateway, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(none.body.error.message).toContain("x-sand-session");
    const other = await call("POST", "/v1/run-tools/mcp", sandGateway, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "x-sand-session": "sess_other" });
    expect(other.body.error.message).toContain("not an Agent Plane run");
    expect((await mcp("run_1", "tools/call", { name: "set_nope", arguments: { value: 1 } })).body.result.isError).toBe(true);
    // The relay names the sandbox's owner: it is required, another owner is refused, the run's own is taken.
    const relayed = async (principal?: string) =>
      call("POST", "/v1/run-tools/mcp", sandGateway, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "x-sand-session": (await sessionOf("run_1")), ...(principal ? { "x-sand-principal": principal } : {}) });
    expect((await relayed()).body.error.message).toBe("the x-sand-principal header is missing");
    expect((await relayed("agent:lab-dev")).body.error.message).toBe("the sandbox's owner is not the owner of this run");
    expect((await relayed("agent:footing-dev")).body.result.tools.length).toBeGreaterThan(0);
    expect((await call("POST", "/v1/run-tools/mcp", sandGateway, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
  });

  test("without the tools setting the path is not there", async () => {
    await setup();
    expect((await call("POST", "/v1/run-tools/mcp", sandGateway, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(404);
  });
});

describe("R-7: a run for a person (identity.mode on-behalf-of)", () => {
  const PERSON_ID = "66666666-6666-6666-6666-666666666666";
  const ASKER = "user:77777777-7777-7777-7777-777777777777";
  const AUTHOR_INPUT = { rulePackId: "b", ruleId: "readme", repoUrl: "https://github.com/acme/widgets.git" };
  const forPerson = (extra: Record<string, unknown> = {}, as: As = footing, key = "key-1") =>
    start({ agent: "footing", persona: "author", input: AUTHOR_INPUT, identity: { mode: "on-behalf-of", subject: PERSON_ID }, ...extra }, as, key);
  const person: As = { principal: `user:${PERSON_ID}` };
  const AUTHOR_OUTPUT = { branch: "agent/footing/readme", summary: "Added a README." };

  test("the session is the person's, through Footing, with the run's repository list; the actor is requestedBy", async () => {
    const { status, body } = await forPerson({ requestedBy: ASKER });
    expect(status).toBe(202);
    expect(body).toMatchObject({ status: "running", identity: { mode: "on-behalf-of", subject: PERSON_ID }, requestedBy: ASKER });
    const session = (await fakeSession("run_1"));
    expect(session.owner).toBe(`user:${PERSON_ID}`);
    expect(session.via).toEqual([FOOTING]);
    expect(session.policy).toEqual({ git: "push-branch", branchPrefix: "agent/footing/", pullRequest: "draft", repositories: ["acme/widgets"] });
    expect(session.events[0]).toMatchObject({ type: "session.created", actor: ASKER });
    expect(session.prompts[0]).toMatchObject({ author: ASKER, actorName: null });
  });

  test("without requestedBy the person is the actor; subject user:<object ID> is the same person", async () => {
    await start({ agent: "footing", persona: "author", input: AUTHOR_INPUT, identity: { mode: "on-behalf-of", subject: `user:${PERSON_ID.toUpperCase()}` } });
    expect((await fakeSession("run_1")).owner).toBe(`user:${PERSON_ID}`);
    expect((await fakeSession("run_1")).prompts[0]!.author).toBe(`user:${PERSON_ID}`);
    expect((await call("GET", "/v1/runs/run_1", footing)).body.identity).toEqual({ mode: "on-behalf-of", subject: PERSON_ID });
  });

  test("every later call names the same person and origin: hints, the end, the archive and the sandbox delete", async () => {
    // The fake Sand answers 404 to a call with another owner or origin, which would make the run resume.
    await forPerson({ requestedBy: ASKER });
    sand.finish((await sessionOf("run_1")), "Working.");
    expect((await call("GET", "/v1/runs/run_1", footing)).body).toMatchObject({ status: "running", resumes: 0 });
    expect((await fakeSession("run_1")).prompts[1]!.author).toBe(ASKER);
    sand.finish((await sessionOf("run_1")), JSON.stringify(AUTHOR_OUTPUT));
    expect((await call("GET", "/v1/runs/run_1", footing)).body).toMatchObject({ status: "succeeded", resumes: 0, result: { output: AUTHOR_OUTPUT } });
    await api.settleRuns();
    expect((await fakeSession("run_1")).archived).toBe(true);
    expect((await runs.get("run_1"))!.sandboxCleanup).toBe("deleted");
    expect(sand.sandboxDeletes).toEqual([{ sandboxId: (await runs.get("run_1"))!.sandboxId!, actor: ASKER }]);
  });

  test("cancel stops the person's turn", async () => {
    await forPerson();
    expect((await call("POST", "/v1/runs/run_1/cancel", footing)).body.status).toBe("cancelled");
    expect((await fakeSession("run_1")).prompts[0]!.final).toBe("canceled");
  });

  test("a run with no repository list is refused (400); a value that is no repository is invalid_input", async () => {
    const reader = await start({ agent: "footing", input: INPUT, identity: { mode: "on-behalf-of", subject: PERSON_ID } });
    expect(reader.body).toMatchObject({ status: 400, code: "invalid_request" });
    expect(reader.body.detail).toContain("repository list");
    const bad = await start({ agent: "footing", persona: "author", input: { ...AUTHOR_INPUT, repoUrl: "not a repository" }, identity: { mode: "on-behalf-of", subject: PERSON_ID } }, footing, "key-2");
    expect(bad.body).toMatchObject({ status: 400, code: "invalid_input" });
    expect(bad.body.errors[0]).toStartWith("/repoUrl: not a repository URL or key");
    expect((await runs.active())).toEqual([]);
    expect(sand.sessions.size).toBe(0);
  });

  test("a person runs only for themselves, with no origin service; an agent cannot", async () => {
    const theirs = await start({ agent: "footing", persona: "author", input: AUTHOR_INPUT, identity: { mode: "on-behalf-of", subject: engineer.principal } }, engineer);
    expect(theirs.status).toBe(202);
    expect((await fakeSession(theirs.body.id)).owner).toBe(engineer.principal);
    expect((await fakeSession(theirs.body.id)).via).toEqual([]);
    const other = await start({ agent: "footing", persona: "author", input: AUTHOR_INPUT, identity: { mode: "on-behalf-of", subject: PERSON_ID } }, engineer, "key-2");
    expect(other.body).toMatchObject({ status: 403, code: "forbidden" });
  });

  test("the run is private: the caller and the person read it; sponsors, auditors and others do not", async () => {
    await forPerson();
    expect((await call("GET", "/v1/runs/run_1", footing)).status).toBe(200);
    expect((await call("GET", "/v1/runs/run_1", person)).status).toBe(200);
    expect((await call("GET", "/v1/runs/run_1", sponsor)).status).toBe(404);
    expect((await call("GET", "/v1/runs/run_1", auditor)).status).toBe(404);
    expect((await call("GET", "/v1/runs/run_1", engineer)).status).toBe(404);
    expect((await call("GET", "/v1/runs/run_1", other)).status).toBe(404);
    expect((await call("POST", "/v1/runs/run_1/cancel", sponsor)).status).toBe(404);
    expect((await call("POST", "/v1/runs/run_1/cancel", person)).body.status).toBe("cancelled");
  });

  test("the output tools take only the person's sandbox", async () => {
    await setup({ tools: true });
    await forPerson();
    const list = async (principal: string) =>
      call("POST", "/v1/run-tools/mcp", sandGateway, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "x-sand-session": (await sessionOf("run_1")), "x-sand-principal": principal });
    expect((await list("agent:footing-dev")).body.error.message).toBe("the sandbox's owner is not the owner of this run");
    expect((await list(`user:${PERSON_ID}`)).body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["set_branch", "set_pullRequestUrl", "set_summary", "get_outputs"]);
  });

  const refusals: [string, number, string, boolean, string][] = [
    ["grant_required", 403, "the person has no grant for the origin", true, `sand services grant ${FOOTING.slice("service:".length)}`],
    ["login_required", 409, "no model login", true, "sand login github"],
    ["policy_required", 400, "policy.git and policy.repositories", false, "repository list"],
    ["forbidden", 403, "the person is not admitted", false, "Sand refused the run"],
  ];
  for (const [code, status, message, retryable, says] of refusals) {
    test(`Sand's ${status} ${code} at the create is a failed run with the code ${code}`, async () => {
      sand.createSession = async () => {
        throw new SandError(status, message, code);
      };
      const { body } = await forPerson();
      expect(body).toMatchObject({ status: "failed", error: { code, retryable } });
      expect(body.error.message).toContain(says);
      expect(body.error.message).toContain(message);
    });
  }

  test("a grant revoked during the run fails it with grant_required", async () => {
    await forPerson();
    sand.waitPrompt = async () => {
      throw new SandError(403, "the grant was revoked", "grant_required");
    };
    expect((await call("GET", "/v1/runs/run_1", footing)).body).toMatchObject({ status: "failed", error: { code: "grant_required" } });
  });

  test("an agent's run: the agent owns it, the service is in via, requestedBy is the actor; no repository list", async () => {
    await start({ agent: "footing", persona: "author", input: AUTHOR_INPUT, requestedBy: ASKER });
    const session = (await fakeSession("run_1"));
    expect(session.owner).toBe("agent:footing-dev");
    expect(session.via).toEqual([FOOTING]);
    expect(session.policy).toEqual({ git: "push-branch", branchPrefix: "agent/footing/", pullRequest: "draft" });
    expect(session.prompts[0]).toMatchObject({ author: ASKER, actorName: null });
    // A refusal of an agent's run keeps its code.
    await setup();
    sand.createSession = async () => {
      throw new SandError(403, "the identity is not in the list of this host", "forbidden");
    };
    expect((await start({ agent: "footing", input: INPUT })).body.error).toMatchObject({ code: "internal", message: "Sand refused the run: the identity is not in the list of this host" });
  });
});

describe("webhooks", () => {
  beforeEach(async () => await setup({ webhooks: true }));
  const withHook = (url = HOOK, as: As = footing) => start({ agent: "footing", input: INPUT, callback: { url } }, as);

  test("a callback host must be registered for the caller (no SSRF)", async () => {
    expect((await withHook("https://evil.example/x")).body).toMatchObject({ status: 400, code: "invalid_request", detail: 'the host "evil.example" is not registered for this caller' });
    expect((await withHook("http://hooks.footing.example/x")).body.detail).toBe("callback.url must be https");
    expect((await withHook("https://hooks.footing.example:8443/x")).body.detail).toBe("callback.url must use the port 443");
    expect((await withHook("https://user:pw@hooks.footing.example/x")).body.detail).toBe("callback.url must have no user or password");
    expect((await withHook(HOOK, engineer)).body.detail).toContain("no registered callback hosts");
    await setup();
    expect((await withHook()).body.detail).toContain("webhooks are not configured");
  });

  test("each change of status is one thin, signed delivery", async () => {
    const { body } = await withHook();
    expect(body.callback).toEqual({ url: HOOK });
    await api.sweepRuns();
    expect(posted).toHaveLength(1);
    expect(posted[0]!.url).toBe(HOOK);
    expect(JSON.parse(posted[0]!.body)).toEqual({ id: "run_1", status: "running", updatedAt: "2026-12-09T10:00:00.000Z" });
    expect(posted[0]!.headers.get("webhook-id")).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(posted[0]!.headers.get("webhook-timestamp")).toBe(String(clock.getTime() / 1000));
    expect(posted[0]!.headers.get("authorization")).toBe(`Bearer token-of-${AUDIENCE}`);
    expect(tokenAsks).toEqual([AUDIENCE]);
    expect(verify(SECRET, posted[0]!.headers, posted[0]!.body)).toBe(true);
    expect(verify("whsec_" + Buffer.from("another secret of 32 bytes here!").toString("base64"), posted[0]!.headers, posted[0]!.body)).toBe(false);
    sand.finish((await sessionOf("run_1")), JSON.stringify(OUTPUT));
    await api.sweepRuns();
    expect(posted.map((entry) => JSON.parse(entry.body).status)).toEqual(["running", "succeeded"]);
    // Delivered: no repeat.
    await api.sweepRuns();
    expect(posted).toHaveLength(2);
  });

  test("a failed delivery is retried on the schedule with the same webhook-id, then given up", async () => {
    await withHook();
    answers = Array(100).fill(500);
    await api.sweepRuns();
    const id = posted[0]!.headers.get("webhook-id");
    expect((await runs.webhooks("run_1"))[0]).toMatchObject({ attempts: 1, nextAt: new Date(clock.getTime() + 5_000).toISOString(), lastError: "the callback answered 500" });
    await api.sweepRuns();
    expect(posted).toHaveLength(1);
    for (const seconds of RETRY_SECONDS) {
      clock = new Date(clock.getTime() + seconds * 1000);
      await api.sweepRuns();
    }
    // The run passed its deadline meanwhile: that change is queued too. The first delivery is given up.
    const first = (await runs.webhooks("run_1"))[0]!;
    expect(first).toMatchObject({ attempts: MAX_ATTEMPTS, deliveredAt: null });
    expect(first.failedAt).not.toBeNull();
    expect(posted.filter((entry) => entry.headers.get("webhook-id") === id)).toHaveLength(MAX_ATTEMPTS);
  });

  test("with no secret a delivery has the token and no signature", async () => {
    hookCallers.set(FOOTING, { hosts: ["hooks.footing.example"], audience: AUDIENCE });
    await withHook();
    await api.sweepRuns();
    expect(posted).toHaveLength(1);
    expect(posted[0]!.headers.get("authorization")).toBe(`Bearer token-of-${AUDIENCE}`);
    expect(posted[0]!.headers.get("webhook-id")).toMatch(/^msg_/);
    expect(posted[0]!.headers.get("webhook-signature")).toBeNull();
  });

  test("a token failure is a failed try on the same schedule, logged without a token", async () => {
    await withHook();
    tokenFailure = "ManagedIdentityCredential: no identity endpoint; had eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJ4In0.c2ln";
    await api.sweepRuns();
    expect(posted).toHaveLength(0);
    const failed = (await runs.webhooks("run_1"))[0]!;
    expect(failed).toMatchObject({ attempts: 1, nextAt: new Date(clock.getTime() + 5_000).toISOString(), deliveredAt: null });
    expect(failed.lastError).toBe(`no token for the audience "${AUDIENCE}": ManagedIdentityCredential: no identity endpoint; had [token]`);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("no token for the audience");
    expect(logged[0]).not.toContain("eyJ");
    // The next try gets a token and delivers.
    tokenFailure = null;
    clock = new Date(clock.getTime() + 5_000);
    await api.sweepRuns();
    expect((await runs.webhooks("run_1"))[0]).toMatchObject({ attempts: 2, deliveredAt: clock.toISOString() });
    expect(posted[0]!.headers.get("authorization")).toBe(`Bearer token-of-${AUDIENCE}`);
  });

  test("no token is asked for or sent when the host is no longer registered for the caller", async () => {
    await withHook();
    hookCallers.set(FOOTING, { hosts: ["other.footing.example"], audience: AUDIENCE });
    await api.sweepRuns();
    expect(posted).toHaveLength(0);
    expect(tokenAsks).toEqual([]);
    expect((await runs.webhooks("run_1"))[0]!.lastError).toBe('the host "hooks.footing.example" is not registered for this caller');
  });

  test("a redirect is a failed try, never followed", async () => {
    await withHook();
    answers = [302];
    await api.sweepRuns();
    expect(posted).toHaveLength(1);
    expect((await runs.webhooks("run_1"))[0]).toMatchObject({ attempts: 1, deliveredAt: null, lastError: "the callback answered 302" });
  });

  test("a retry after a failure can succeed", async () => {
    await withHook();
    answers = [503];
    await api.sweepRuns();
    clock = new Date(clock.getTime() + 5_000);
    await api.sweepRuns();
    expect((await runs.webhooks("run_1"))[0]).toMatchObject({ attempts: 2, deliveredAt: clock.toISOString() });
  });
});

describe("OpenAPI", () => {
  test("GET /v1/openapi.json needs no sign-in", async () => {
    const { status, body } = await call("GET", "/v1/openapi.json", null);
    expect(status).toBe(200);
    expect(Object.keys(body.paths)).toEqual(["/v1/agents", "/v1/agents/{id}/personas/{persona}", "/v1/runs", "/v1/runs/{id}", "/v1/runs/{id}/cancel", "/v1/runs/{id}/questions", "/v1/runs/{id}/questions/{question}", "/v1/runs/{id}/artifacts/{name}"]);
  });
});

describe("parseOutput", () => {
  test("one JSON value, with or without a fence", () => {
    expect(parseOutput('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseOutput('```\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseOutput("Here: {}").ok).toBe(false);
  });
});

describe("webhook settings", () => {
  const caller = "service:00000000-0000-0000-0000-00000000f001";
  const audience = "api://00000000-0000-0000-0000-0000000f0071";
  test("AGENTPLANE_WEBHOOKS takes the audience, and the secret from the named variable", () => {
    const parsed = parseWebhookCallers(JSON.stringify([{ caller, hosts: ["Hooks.Example.com"], audience: `${audience}/`, secretEnv: "HOOK_SECRET" }]), { HOOK_SECRET: SECRET });
    expect(parsed).toEqual(new Map([[caller, { hosts: ["hooks.example.com"], audience, secret: SECRET }]]));
  });
  test("the secret is optional; the audience is required", () => {
    expect(parseWebhookCallers(JSON.stringify([{ caller, hosts: ["a.example"], audience }]), {})).toEqual(new Map([[caller, { hosts: ["a.example"], audience }]]));
    expect(parseWebhookCallers(JSON.stringify([{ caller, hosts: ["a.example"], secretEnv: "S" }]), { S: SECRET })).toBe(
      `AGENTPLANE_WEBHOOKS: ${caller} needs audience (api://<app ID> of the receiver)`,
    );
    expect(parseWebhookCallers(JSON.stringify([{ caller, hosts: ["a.example"], audience: `${audience}/.default` }]), {})).toContain('without "/.default"');
    expect(parseWebhookCallers(JSON.stringify([{ caller, hosts: ["a.example"], audience: "not a uri" }]), {})).toContain("needs audience");
  });
  test("bad settings are refused, without the secret in the message", () => {
    expect(parseWebhookCallers("{", {})).toBe("AGENTPLANE_WEBHOOKS is not JSON");
    expect(parseWebhookCallers(JSON.stringify([{ caller: "user:x", hosts: ["a"], audience }]), {})).toContain("caller must be");
    expect(parseWebhookCallers(JSON.stringify([{ caller, hosts: [], audience }]), {})).toContain("needs hosts");
    const short = parseWebhookCallers(JSON.stringify([{ caller, hosts: ["a.example"], audience, secretEnv: "S" }]), { S: "whsec_c2hvcnQ=" });
    expect(short).toBe(`AGENTPLANE_WEBHOOKS: ${caller}: the variable S: a webhook secret has at least 24 bytes (base64 after whsec_)`);
  });
});

describe("webhook tokens", () => {
  test("a token is cached for each audience until shortly before it ends", async () => {
    let now = Date.parse("2026-12-09T10:00:00.000Z");
    const asked: string[] = [];
    const tokens = cachedTokens(async (scope) => {
      asked.push(scope);
      return { token: `t${asked.length}`, expiresOnTimestamp: now + 3600_000 };
    }, () => now);
    expect(await tokens("api://a")).toBe("t1");
    expect(await tokens("api://a")).toBe("t1");
    expect(await tokens("api://b/")).toBe("t2");
    expect(asked).toEqual(["api://a/.default", "api://b/.default"]);
    now += 3600_000 - TOKEN_RENEW_MS - 1;
    expect(await tokens("api://a")).toBe("t1");
    now += 1;
    expect(await tokens("api://a")).toBe("t3");
  });

  test("no token is an error that names the audience", async () => {
    const tokens = cachedTokens(async () => null, () => 0);
    await expect(tokens("api://a")).rejects.toThrow('no token for the audience "api://a"');
  });
});

describe("the sandbox at the end of a run", () => {
  const sandboxOf = async (id: string) => (await runs.get(id))!.sandboxId!;
  const deleted = () => sand.sandboxDeletes.map((entry) => entry.sandboxId);

  /** Each way to a final status, from a running run_1. */
  const ends: [string, () => Promise<void>][] = [
    ["succeeded", async () => {
      sand.finish((await sessionOf("run_1")), JSON.stringify(OUTPUT));
      await call("GET", "/v1/runs/run_1", footing);
    }],
    ["failed", async () => {
      for (let i = 0; i < 4; i++) {
        sand.finish((await sessionOf("run_1")), "");
        await call("GET", "/v1/runs/run_1", footing);
      }
    }],
    ["cancelled", async () => {
      await call("POST", "/v1/runs/run_1/cancel", footing);
    }],
    ["timed_out", async () => {
      clock = new Date(clock.getTime() + 600_000);
      await call("GET", "/v1/runs/run_1", footing);
    }],
  ];

  for (const [status, end] of ends) {
    test(`${status}: the session is archived, then the sandbox is deleted as the agent; the outputs are stored first`, async () => {
      await start({ agent: "footing", input: INPUT });
      const sandbox = (await sandboxOf("run_1"));
      const identity = (await runs.get("run_1"))!.identity;
      // What Agent Plane holds when Sand gets the delete.
      let atDelete: { status: string; archived: boolean; output: unknown } | null = null;
      const remove = sand.deleteSandbox.bind(sand);
      sand.deleteSandbox = async (input) => {
        const run = (await runs.get("run_1"))!;
        atDelete = { status: run.status, archived: (await fakeSession("run_1")).archived, output: run.output };
        return remove(input);
      };
      await end();
      await api.settleRuns();
      const run = (await runs.get("run_1"))!;
      expect(run.status).toBe(status as any);
      expect(run).toMatchObject({ sandboxCleanup: "deleted", sandboxCleanupAttempts: 1, sandboxCleanupError: null });
      expect(sand.sandboxDeletes).toEqual([{ sandboxId: sandbox, actor: `agent:${identity}` }]);
      expect(atDelete!).toEqual({ status, archived: true, output: status === "succeeded" ? OUTPUT : null });
      // The run reads the same afterwards, and a sweep deletes nothing more.
      expect((await call("GET", "/v1/runs/run_1", footing)).body.status).toBe(status);
      await api.sweepRuns();
      expect(sand.deleteTries).toBe(1);
    });
  }

  test("a run that resumes keeps its sandbox: in the same session, and while it waits for Sand to resume", async () => {
    await start({ agent: "footing", input: INPUT });
    const sandbox = (await sandboxOf("run_1"));
    sand.finish((await sessionOf("run_1")), JSON.stringify({ commit: "abc1234" }));
    await call("GET", "/v1/runs/run_1", footing);
    // The turn fails and Sand is down: the run stays `resuming`.
    const sendPrompt = sand.sendPrompt.bind(sand);
    let down = true;
    sand.sendPrompt = async (input) => {
      if (down) throw new SandError(503, "down");
      return sendPrompt(input);
    };
    sand.finish((await sessionOf("run_1")), null);
    expect((await call("GET", "/v1/runs/run_1", footing)).body).toMatchObject({ status: "resuming", resumes: 1 });
    await api.sweepRuns();
    await api.settleRuns();
    expect((await runs.get("run_1"))!).toMatchObject({ status: "resuming", sandboxId: sandbox, sandboxCleanup: null });
    expect((await fakeSession("run_1")).archived).toBe(false);
    expect(sand.deleteTries).toBe(0);
    // Sand is back: the run resumes in the same sandbox, and ends.
    down = false;
    await api.sweepRuns();
    expect((await runs.get("run_1"))!).toMatchObject({ status: "running", sandboxId: sandbox });
    expect(sand.deleteTries).toBe(0);
    sand.finish((await sessionOf("run_1")), JSON.stringify(OUTPUT));
    await call("GET", "/v1/runs/run_1", footing);
    await api.settleRuns();
    expect((await runs.get("run_1"))!).toMatchObject({ status: "succeeded", sandboxCleanup: "deleted" });
    expect(deleted()).toEqual([sandbox]);
  });

  test("a failed delete leaves the run's status, is kept on the run, and the sweep tries again", async () => {
    await start({ agent: "footing", input: INPUT });
    const sandbox = (await sandboxOf("run_1"));
    sand.failDeletes = 1;
    sand.finish((await sessionOf("run_1")), JSON.stringify(OUTPUT));
    await call("GET", "/v1/runs/run_1", footing);
    await api.settleRuns();
    expect((await runs.get("run_1"))!).toMatchObject({ status: "succeeded", output: OUTPUT, sandboxCleanup: "failed", sandboxCleanupAttempts: 1, sandboxCleanupError: "Sand is not there" });
    expect((await call("GET", "/v1/runs/run_1", footing)).body).toMatchObject({ status: "succeeded", result: { output: OUTPUT } });
    expect(deleted()).toEqual([]);
    expect(logged).toEqual([`agentplane: the delete of sandbox ${sandbox} of run run_1 failed (try 1 of ${MAX_CLEANUP_ATTEMPTS}): Sand is not there`]);
    await api.sweepRuns();
    expect((await runs.get("run_1"))!).toMatchObject({ status: "succeeded", sandboxCleanup: "deleted", sandboxCleanupAttempts: 2, sandboxCleanupError: null });
    expect(deleted()).toEqual([sandbox]);
    await api.sweepRuns();
    expect(sand.deleteTries).toBe(2);
  });

  test("the tries are bounded: after the last failed one the sweep stops", async () => {
    await start({ agent: "footing", input: INPUT });
    sand.failDeletes = 100;
    sand.finish((await sessionOf("run_1")), JSON.stringify(OUTPUT));
    await call("GET", "/v1/runs/run_1", footing);
    await api.settleRuns();
    for (let i = 0; i < MAX_CLEANUP_ATTEMPTS + 3; i++) await api.sweepRuns();
    expect(sand.deleteTries).toBe(MAX_CLEANUP_ATTEMPTS);
    expect(logged).toHaveLength(MAX_CLEANUP_ATTEMPTS);
    expect(logged.at(-1)).toContain(`try ${MAX_CLEANUP_ATTEMPTS} of ${MAX_CLEANUP_ATTEMPTS}, the last`);
    expect((await runs.get("run_1"))!).toMatchObject({ status: "succeeded", sandboxCleanup: "failed", sandboxCleanupAttempts: MAX_CLEANUP_ATTEMPTS });
  });

  test("Sand's 404 (the sandbox is gone already) is a done delete", async () => {
    await start({ agent: "footing", input: INPUT });
    sand.deleteSandbox = async () => {
      sand.deleteTries += 1;
      throw new SandError(404, "no such sandbox");
    };
    sand.finish((await sessionOf("run_1")), JSON.stringify(OUTPUT));
    await call("GET", "/v1/runs/run_1", footing);
    await api.settleRuns();
    expect((await runs.get("run_1"))!).toMatchObject({ status: "succeeded", sandboxCleanup: "deleted", sandboxCleanupAttempts: 1 });
    await api.sweepRuns();
    expect(sand.deleteTries).toBe(1);
  });

  test("a delete that a restart cut off (pending, no try) is done by the sweep, after the archive", async () => {
    await start({ agent: "footing", input: INPUT });
    const sandbox = (await sandboxOf("run_1"));
    // As a replica that stopped right after it stored the end.
    await runs.update("run_1", { status: "succeeded", output: OUTPUT, finishedAt: clock.toISOString(), sandboxCleanup: "pending" });
    await api.sweepRuns();
    expect((await fakeSession("run_1")).archived).toBe(true);
    expect((await runs.get("run_1"))!).toMatchObject({ status: "succeeded", sandboxCleanup: "deleted", sandboxCleanupAttempts: 1 });
    expect(deleted()).toEqual([sandbox]);
  });

  test("keep mode: the session is archived and the sandbox is kept", async () => {
    await setup({ cleanup: "keep" });
    await start({ agent: "footing", input: INPUT });
    sand.finish((await sessionOf("run_1")), JSON.stringify(OUTPUT));
    await call("GET", "/v1/runs/run_1", footing);
    await api.settleRuns();
    await api.sweepRuns();
    expect((await runs.get("run_1"))!).toMatchObject({ status: "succeeded", sandboxCleanup: "kept", sandboxCleanupAttempts: 0 });
    expect((await fakeSession("run_1")).archived).toBe(true);
    expect(sand.deleteTries).toBe(0);
  });

  test("a run with no sandbox yet ends with no delete", async () => {
    const createSession = sand.createSession.bind(sand);
    sand.createSession = async () => {
      throw new SandError(503, "down");
    };
    await start({ agent: "footing", input: INPUT });
    await call("POST", "/v1/runs/run_1/cancel", footing);
    await api.settleRuns();
    await api.sweepRuns();
    expect((await runs.get("run_1"))!).toMatchObject({ status: "cancelled", sandboxId: null, sandboxCleanup: null });
    expect(sand.deleteTries).toBe(0);
    sand.createSession = createSession;
  });
});

describe("questions to the run's person (questions.route owner)", () => {
  const PERSON_ID = "66666666-6666-6666-6666-666666666666";
  const person: As = { principal: `user:${PERSON_ID}` };
  const AUTHOR_INPUT = { rulePackId: "b", ruleId: "readme", repoUrl: "https://github.com/acme/widgets.git" };
  const AUTHOR_OUTPUT = { branch: "agent/footing/readme", summary: "Added a README." };
  const ASK = { kind: "question" as const, title: "Which file holds the setup steps?", options: ["README.md", "docs/setup.md"], allowOther: true };
  const forPerson = (extra: Record<string, unknown> = {}, key = "key-1") =>
    start({ agent: "footing", persona: "author", input: AUTHOR_INPUT, identity: { mode: "on-behalf-of", subject: PERSON_ID }, questions: { route: "owner" }, ...extra }, footing, key);

  test("the route needs a person; route off is the default", async () => {
    const refused = await start({ agent: "footing", input: INPUT, questions: { route: "owner" } });
    expect(refused.status).toBe(400);
    expect(refused.body.errors ?? [refused.body.detail]).toBeDefined();
    const plain = await start({ agent: "footing", input: INPUT }, footing, "key-2");
    expect(plain.body.questions).toBeUndefined();
    expect((await fakeSession(plain.body.id)).questions).toEqual({ route: "off" });
    expect((await call("GET", "/v1/agents", footing)).body.agents[0].features).toContain("questions.owner");
  });

  test("an open question makes the run wait past its deadline; the answer goes to Sand as the person; the deadline moves on", async () => {
    await setup({ sessionLimits: true });
    const made = await forPerson();
    expect(made.body.questions).toEqual({ route: "owner", waiting: null });
    const session = await fakeSession("run_1");
    expect(session.questions).toEqual({ route: "parent" });
    // Sand gets no time limit: Agent Plane stops the deadline while the run waits.
    expect(session.limits).toEqual({ maxTurns: 150 });
    const asked = sand.ask(await sessionOf("run_1"), ASK);
    clock = new Date(clock.getTime() + 60_000);
    let view = (await call("GET", "/v1/runs/run_1", footing)).body;
    expect(view.status).toBe("running");
    expect(view.questions.waiting).toMatchObject({ since: "2026-12-09T10:01:00.000Z", questions: [{ id: asked, kind: "question", title: ASK.title, options: ASK.options, allowOther: true }] });
    expect((await call("GET", "/v1/runs/run_1/questions", footing)).body.questions.map((q: any) => q.id)).toEqual([asked]);
    // Two hours: past the deadline and the inactivity limit. The run still waits.
    expect(Date.parse(made.body.deadlineAt)).toBeLessThan(clock.getTime() + 2 * 3_600_000);
    clock = new Date(clock.getTime() + 2 * 3_600_000);
    view = (await call("GET", "/v1/runs/run_1", footing)).body;
    expect(view).toMatchObject({ status: "running", resumes: 0 });
    // Another app may not answer; the caller that made the run answers for the person.
    expect((await call("POST", `/v1/runs/run_1/questions/${asked}`, other, { clientRequestId: "a-1", values: [["README.md"]] })).status).toBe(404);
    const answered = await call("POST", `/v1/runs/run_1/questions/${asked}`, footing, { clientRequestId: "a-1", values: [["README.md"]] });
    expect(answered.status).toBe(200);
    expect(answered.body.questions).toEqual({ route: "owner", waiting: null });
    // The deadline moves on by the 2 hours that the run waited.
    expect(Date.parse(answered.body.deadlineAt) - Date.parse(made.body.deadlineAt)).toBe(2 * 3_600_000);
    const request = sand.requestsOf(await sessionOf("run_1")).find((entry) => entry.id === asked)!;
    expect(request).toMatchObject({ status: "resolved", resolvedBy: person.principal });
    // The first answer wins.
    const again = await call("POST", `/v1/runs/run_1/questions/${asked}`, footing, { clientRequestId: "a-2", values: [["docs/setup.md"]] });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("not_open");
    sand.finish(await sessionOf("run_1"), JSON.stringify(AUTHOR_OUTPUT));
    expect((await call("GET", "/v1/runs/run_1", footing)).body.status).toBe("succeeded");
  });

  test("a run that nobody answers fails as unanswered after 7 days", async () => {
    await forPerson();
    sand.ask(await sessionOf("run_1"), ASK);
    await call("GET", "/v1/runs/run_1", footing);
    clock = new Date(clock.getTime() + 7 * 86_400_000);
    const { body } = await call("GET", "/v1/runs/run_1", footing);
    expect(body).toMatchObject({ status: "failed", error: { code: "unanswered", retryable: true } });
    expect((await call("POST", "/v1/runs/run_1/questions/req-1", footing, { clientRequestId: "a-1", values: [["x"]] })).body.code).toBe("not_open");
  });

  test("a webhook goes out when a question opens and when it is answered", async () => {
    await setup({ webhooks: true });
    await forPerson({ callback: { url: HOOK } });
    const before = (await runs.webhooks("run_1")).length;
    const asked = sand.ask(await sessionOf("run_1"), ASK);
    clock = new Date(clock.getTime() + 1000);
    await call("GET", "/v1/runs/run_1", footing);
    clock = new Date(clock.getTime() + 1000);
    await call("POST", `/v1/runs/run_1/questions/${asked}`, footing, { clientRequestId: "a-1", values: [["README.md"]] });
    const after = (await runs.webhooks("run_1")).map((delivery) => JSON.parse(delivery.body).status);
    expect(after.slice(before)).toEqual(["running", "running"]);
  });

  test("a run without the route takes no answers", async () => {
    await start({ agent: "footing", input: INPUT });
    const { status, body } = await call("POST", "/v1/runs/run_1/questions/req-1", footing, { clientRequestId: "a-1", values: [["x"]] });
    expect(status).toBe(409);
    expect(body.code).toBe("not_open");
  });
});
