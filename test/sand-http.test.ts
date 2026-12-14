import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createApi, type Api } from "../src/api.ts";
import { devAuthenticator } from "../src/auth.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { RunStore } from "../src/runs/store.ts";
import { HttpSandClient, MCP_TOOL_ENFORCEMENT_FEATURE, SandError } from "../src/sand.ts";
import { ConversationStore } from "../src/store.ts";
import { EXAMPLE, PERSON, LAB_TEAM } from "./helpers.ts";

/** A small Sand with the answer shapes of sand `src/control/sessions/api.ts` (section 11 of docs/agent-host.md). */
interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: any;
}
const seen: Seen[] = [];
let seq = 0;
const receipts = new Map<string, any>();
const items: { item: any; firstSeq: number; lastSeq: number; promptId: string | null }[] = [];
const prompts: { id: string; author: string; content: string; status: string; createdAt: string; clientRequestId: string }[] = [];
let refuse: number | null = null;
/** The requests of the session (Sand E2); null: a Sand before 0.33.0 (no such path). */
let requests: { id: string; promptId: string | null; request: any; status: string; createdAt: string; resolvedAt: string | null }[] | null = null;
let sandFeatures = [MCP_TOOL_ENFORCEMENT_FEATURE];
/** Sand's `error.code` of a refusal. */
let refuseCode = "forbidden";

function finish(promptId: string, text: string) {
  const prompt = prompts.find((entry) => entry.id === promptId)!;
  prompt.status = "completed";
  seq += 1;
  items.push({ item: { kind: "tool_call", id: `tc_${promptId}`, name: "Read", status: "completed", detail: { type: "read", path: "a" } }, firstSeq: seq, lastSeq: seq, promptId });
  seq += 1;
  items.push({ item: { kind: "assistant_message", id: `am_${promptId}`, text }, firstSeq: seq, lastSeq: seq, promptId });
  seq += 1;
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (request) => {
    const url = new URL(request.url);
    const text = await request.text();
    seen.push({ method: request.method, path: url.pathname + url.search, headers: Object.fromEntries(request.headers), body: text ? JSON.parse(text) : undefined });
    if (request.method === "GET" && url.pathname === "/v1/version") return Response.json({ version: "dev", api: 1, features: sandFeatures });
    if (refuse) return Response.json({ error: { code: refuseCode, message: "the identity is not in the list of this host" } }, { status: refuse });
    const parts = url.pathname.split("/").filter(Boolean);
    if (request.method === "POST" && url.pathname === "/v1/sessions") {
      const body = JSON.parse(text);
      const found = receipts.get(body.clientRequestId);
      if (found) return Response.json(found, { status: 201 });
      seq += 1;
      const answer = { session: { id: "ses_1", currentSandboxId: "sbx_1", status: "starting", lastSeq: seq, title: body.title }, sandbox: { sandboxId: "sbx_1", name: "x" } };
      receipts.set(body.clientRequestId, answer);
      return Response.json(answer, { status: 201 });
    }
    if (parts[1] === "sessions" && parts[2] === "ses_1") {
      if (parts.length === 3) {
        const queue = prompts.filter((prompt) => prompt.status === "queued" || prompt.status === "processing");
        const last = prompts.at(-1);
        return Response.json({
          session: { id: "ses_1", status: queue.length ? "running" : "idle", lastSeq: seq },
          queue,
          items: [],
          failure: last?.status === "failed" ? { promptId: last.id, content: last.content, error: "model overloaded", recovery: "" } : null,
          lastSeq: seq,
        });
      }
      if (parts[3] === "items") {
        // Sand's query: lastSeq > after, in the order of firstSeq, at most limit (default 200, most 2000).
        const after = Number(url.searchParams.get("after") ?? 0);
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 200), 2000);
        return Response.json({ items: items.filter((entry) => entry.lastSeq > after).sort((a, b) => a.firstSeq - b.firstSeq).slice(0, limit) });
      }
      if (parts[3] === "prompts" && request.method === "POST") {
        const body = JSON.parse(text);
        const found = prompts.find((prompt) => prompt.clientRequestId === body.clientRequestId);
        if (found) return Response.json({ prompt: found }, { status: 200 });
        const id = `p${prompts.length + 1}`;
        const author = request.headers.get("x-sand-actor")!;
        const processing = prompts.some((prompt) => prompt.status === "processing");
        const prompt = { id, author, content: body.content, status: processing ? "queued" : "processing", createdAt: new Date().toISOString(), clientRequestId: body.clientRequestId };
        prompts.push(prompt);
        if (!processing) {
          seq += 1;
          items.push({ item: { kind: "user_message", id: `u_${id}`, text: body.content, author, promptId: id }, firstSeq: seq, lastSeq: seq, promptId: id });
        }
        return Response.json({ prompt }, { status: 202 });
      }
      if (parts[3] === "requests" && requests && request.method === "GET" && parts.length === 4) {
        const status = url.searchParams.get("status");
        return Response.json({ requests: requests.filter((entry) => !status || entry.status === status) });
      }
      if (parts[3] === "requests" && requests && request.method === "POST" && parts.length === 5) {
        // Sand does not decode the request ID of the path.
        const open = requests.find((entry) => entry.id === parts[4] && entry.status === "open");
        if (!open) return Response.json({ error: { code: "conflict", message: "the request is not open" } }, { status: 409 });
        const body = JSON.parse(text);
        const value = body.resolution.values?.[0]?.[0];
        if (!open.request.options.includes(value)) return Response.json({ error: { code: "invalid_answer", message: `"${value}" is not an option for question 1` } }, { status: 400 });
        open.status = "resolved";
        return Response.json({ resolved: open.id, delivered: true });
      }
      if (parts[3] === "interrupt" && request.method === "POST") {
        const processing = prompts.find((prompt) => prompt.status === "processing");
        if (!processing) return Response.json({ error: { code: "no_bridge", message: "there is no processing prompt to interrupt without a connected bridge" } }, { status: 409 });
        processing.status = "canceled";
        return Response.json({ commandId: "cmd_1" });
      }
      if (parts[3] === "prompts" && parts[5] === "wait") {
        const prompt = prompts.find((entry) => entry.id === parts[4]);
        if (!prompt) return Response.json({ error: { code: "not_found", message: "no such prompt" } }, { status: 404 });
        const status = prompt.status === "completed" ? "done" : prompt.status === "failed" ? "failed" : "running";
        return Response.json({ status, prompt, bridge: true, sessionStatus: "running" });
      }
    }
    if (request.method === "DELETE" && url.pathname === "/v1/sandboxes/sbx_1") return Response.json({ revoked: 1 });
    return Response.json({ error: { code: "not_found", message: "no such path" } }, { status: 404 });
  },
});
afterAll(() => server.stop(true));

const { registry } = loadRegistry(EXAMPLE);
const ADA = `user:${PERSON}`;
let client: HttpSandClient;

beforeEach(() => {
  seen.length = 0;
  items.length = 0;
  prompts.length = 0;
  receipts.clear();
  seq = 0;
  refuse = null;
  refuseCode = "forbidden";
  sandFeatures = [MCP_TOOL_ENFORCEMENT_FEATURE];
  requests = null;
  client = new HttpSandClient({ baseUrl: `http://127.0.0.1:${server.port}/`, token: async () => "test-token", model: "anthropic/claude-x" });
});

describe("HttpSandClient", () => {
  test("feature detection reads Sand's public version feature list", async () => {
    expect(await client.supportsFeature(MCP_TOOL_ENFORCEMENT_FEATURE)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "GET", path: "/v1/version", headers: { accept: "application/json" } });
    expect(seen[0]!.headers).not.toHaveProperty("authorization");

    sandFeatures = [];
    expect(await client.supportsFeature(MCP_TOOL_ENFORCEMENT_FEATURE)).toBe(false);
  });

  test("create session: the path, the body and the host headers", async () => {
    const ref = await client.createSession({
      identity: "lab-dev",
      actor: ADA,
      actorName: "Ada Lab",
      title: "Chat with Lab",
      labels: { "agentplane.agent": "lab" },
      switchboardProfile: "reviewer",
      instructions: "You are the agent.",
      mcp: { servers: { default: { gateway: "default", tools: ["github__*", "ado__*"], enforce: true } } },
      policy: { git: "push-branch", branchPrefix: "agent/lab/", pullRequest: "draft" },
      clientRequestId: "ap-0123456789",
    });
    expect(ref).toEqual({ sessionId: "ses_1", sandboxId: "sbx_1" });
    const [call] = seen;
    expect(call!.method).toBe("POST");
    expect(call!.path).toBe("/v1/sessions");
    expect(call!.headers).toMatchObject({
      authorization: "Bearer test-token",
      "x-sand-owner": "agent:lab-dev",
      "x-sand-actor": ADA,
      "x-sand-actor-name": "Ada Lab",
    });
    expect(call!.body).toEqual({
      harness: "omp",
      backend: "cloud",
      sandbox: { new: {} },
      title: "Chat with Lab",
      labels: { "agentplane.agent": "lab" },
      clientRequestId: "ap-0123456789",
      model: "anthropic/claude-x",
      instructions: "You are the agent.",
      mcp: { servers: { default: { gateway: "default", tools: ["github__*", "ado__*"], enforce: true } } },
      policy: { git: "push-branch", branchPrefix: "agent/lab/", pullRequest: "draft" },
    });
    // switchboardProfile is not a field of Sand's API.
    expect(call!.body).not.toHaveProperty("switchboardProfile");
  });

  test("no instructions and no MCP servers: the fields are not sent", async () => {
    await client.createSession({ identity: "lab-dev", actor: ADA, title: "t", labels: {}, clientRequestId: "ap-0123456789" });
    expect(seen[0]!.body).not.toHaveProperty("instructions");
    expect(seen[0]!.body).not.toHaveProperty("mcp");
    expect(seen[0]!.body).not.toHaveProperty("policy");
  });

  test("a name that is not ASCII is sent URI-encoded", async () => {
    await client.createSession({ identity: "lab-dev", actor: ADA, actorName: "Åda", title: "t", labels: {}, clientRequestId: "ap-0123456789" });
    expect(seen[0]!.headers["x-sand-actor-name"]).toBe("%C3%85da");
  });

  test("prompt, transcript and wait", async () => {
    await client.createSession({ identity: "lab-dev", actor: ADA, title: "t", labels: {}, clientRequestId: "ap-0123456789" });
    const { promptId } = await client.sendPrompt({ identity: "lab-dev", sessionId: "ses_1", actor: ADA, content: "hi", clientRequestId: "ap-aaaaaaaaaa" });
    expect(seen.at(-1)).toMatchObject({ method: "POST", path: "/v1/sessions/ses_1/prompts", body: { clientRequestId: "ap-aaaaaaaaaa", content: "hi" } });
    expect((await client.waitPrompt({ identity: "lab-dev", sessionId: "ses_1", promptId, timeoutSeconds: 3 })).status).toBe("running");
    expect(seen.at(-1)!.path).toBe(`/v1/sessions/ses_1/prompts/${promptId}/wait?timeout=3`);
    finish(promptId, "**done**");
    const transcript = await client.transcript({ identity: "lab-dev", sessionId: "ses_1", after: 0 });
    expect(seen.map((entry) => entry.path).slice(-2).sort()).toEqual(["/v1/sessions/ses_1", "/v1/sessions/ses_1/items?after=0&limit=2000"]);
    expect(transcript.items.map((entry) => entry.item.kind)).toEqual(["user_message", "tool_call", "assistant_message"]);
    expect(transcript.open).toEqual([]);
    expect(transcript.lastSeq).toBe(seq);
  });

  test("a long transcript: every page of items, and the cursor at the end", async () => {
    // 4500 items; every tenth item changed again at the end (a tool call that ended later).
    for (let n = 1; n <= 4500; n++) items.push({ item: { kind: "tool_call", id: `t${n}`, status: "running" }, firstSeq: n, lastSeq: n, promptId: "p1" });
    seq = 4500;
    for (const entry of items.filter((_, i) => i % 10 === 0)) entry.lastSeq = ++seq;
    const transcript = await client.transcript({ identity: "lab-dev", sessionId: "ses_1", after: 0 });
    expect(transcript.items).toHaveLength(4500);
    expect(new Set(transcript.items.map((entry) => entry.item.id)).size).toBe(4500);
    expect(transcript.items.map((entry) => entry.lastSeq)).toEqual([...transcript.items.map((entry) => entry.lastSeq)].sort((a, b) => a - b));
    expect(transcript.lastSeq).toBe(seq);
    expect(seen.filter((entry) => entry.path.includes("/items")).map((entry) => entry.path.split("?")[1])).toEqual([
      "after=0&limit=2000",
      "after=2000&limit=2000",
      "after=3800&limit=2000",
    ]);
    // A read after a cursor gets only what changed after it.
    const later = await client.transcript({ identity: "lab-dev", sessionId: "ses_1", after: 4600 });
    expect(later.items.map((entry) => entry.lastSeq)).toEqual(items.filter((entry) => entry.lastSeq > 4600).map((entry) => entry.lastSeq));
  });

  test("the question route goes in the create body", async () => {
    await client.createSession({ identity: "lab-dev", actor: ADA, title: "t", labels: {}, questions: { route: "off" }, clientRequestId: "ap-0123456789" });
    expect(seen[0]!.body.questions).toEqual({ route: "off" });
  });

  test("interrupt: the path, the body and the actor; Sand's 409 when no prompt runs", async () => {
    await client.createSession({ identity: "lab-dev", actor: ADA, title: "t", labels: {}, clientRequestId: "ap-0123456789" });
    await client.sendPrompt({ identity: "lab-dev", sessionId: "ses_1", actor: ADA, content: "hi", clientRequestId: "ap-aaaaaaaaaa" });
    expect(await client.interrupt({ identity: "lab-dev", sessionId: "ses_1", actor: ADA, actorName: "Ada Lab", clientRequestId: "ap-bbbbbbbbbb" })).toEqual({ interrupted: true });
    expect(seen.at(-1)).toMatchObject({ method: "POST", path: "/v1/sessions/ses_1/interrupt", body: { clientRequestId: "ap-bbbbbbbbbb" } });
    expect(seen.at(-1)!.headers).toMatchObject({ "x-sand-owner": "agent:lab-dev", "x-sand-actor": ADA, "x-sand-actor-name": "Ada Lab" });
    const error = await client.interrupt({ identity: "lab-dev", sessionId: "ses_1", actor: ADA, clientRequestId: "ap-cccccccccc" }).catch((cause) => cause);
    expect(error).toBeInstanceOf(SandError);
    expect(error.status).toBe(409);
  });

  test("delete sandbox: the path, the owner and the actor; Sand's 404 when it is gone", async () => {
    await client.deleteSandbox({ identity: "footing-dev", sandboxId: "sbx_1", actor: "agent:footing-dev" });
    expect(seen.at(-1)).toMatchObject({ method: "DELETE", path: "/v1/sandboxes/sbx_1", body: undefined });
    expect(seen.at(-1)!.headers).toMatchObject({ "x-sand-owner": "agent:footing-dev", "x-sand-actor": "agent:footing-dev" });
    const error = await client.deleteSandbox({ identity: "footing-dev", sandboxId: "sbx_2", actor: "agent:footing-dev" }).catch((cause) => cause);
    expect(error).toBeInstanceOf(SandError);
    expect(error.status).toBe(404);
  });

  test("a failed prompt: the transcript has Sand's error", async () => {
    await client.createSession({ identity: "lab-dev", actor: ADA, title: "t", labels: {}, clientRequestId: "ap-0123456789" });
    const { promptId } = await client.sendPrompt({ identity: "lab-dev", sessionId: "ses_1", actor: ADA, content: "hi", clientRequestId: "ap-aaaaaaaaaa" });
    prompts.find((prompt) => prompt.id === promptId)!.status = "failed";
    const transcript = await client.transcript({ identity: "lab-dev", sessionId: "ses_1", after: 0 });
    expect(transcript).toMatchObject({ failedPromptId: promptId, failureError: "model overloaded" });
  });

  test("a refusal is a SandError with Sand's message", async () => {
    refuse = 403;
    const error = await client.createSession({ identity: "x", actor: ADA, title: "t", labels: {}, clientRequestId: "ap-0123456789" }).catch((cause) => cause);
    expect(error).toBeInstanceOf(SandError);
    expect(error.status).toBe(403);
    expect(error.message).toContain("not in the list");
  });
});

describe("the chat API on HttpSandClient", () => {
  test("a chat: Sand's items become messages; tool calls are skipped", async () => {
    const store = new ConversationStore();
    const api = createApi({ registry: () => registry, authenticate: devAuthenticator(), conversations: { store, sand: client, environment: "dev" } });
    const headers = { "x-agentplane-principal": ADA, "x-agentplane-name": "Ada Lab", "x-agentplane-groups": LAB_TEAM, "content-type": "application/json" };
    const created = await api(new Request("http://local/v1/chats", { method: "POST", headers, body: JSON.stringify({ agentId: "lab", content: "Stock of 42?", clientRequestId: "c1" }) }));
    expect(created.status).toBe(201);
    const { conversation } = (await created.json()) as any;
    expect(seen.find((entry) => entry.path === "/v1/sessions")!.body.labels).toEqual({ "agentplane.agent": "lab", "agentplane.kind": "chat", "agentplane.persona": "reviewer" });
    // Agent Plane is the parent of the agent's questions in a chat (Sand E6).
    expect(seen.find((entry) => entry.path === "/v1/sessions")!.body.questions).toEqual({ route: "parent" });
    finish(prompts[0]!.id, "There are **12**.");

    const read = await api(new Request(`http://local/v1/conversations/${conversation.id}/messages?wait=2`, { headers }));
    const page = (await read.json()) as any;
    expect(page.messages.map((m: any) => [m.author.kind, m.author.name ?? m.author.displayName, m.text, m.status])).toEqual([
      ["person", "Ada Lab", "Stock of 42?", "done"],
      ["agent", "Lab", "There are **12**.", undefined],
    ]);
    expect(page.messages[0].id).toBe(`u_${prompts[0]!.id}`);
    expect(page.conversation.status).toBe("idle");
    expect(page.cursor).toBe(seq);
    // Every call names the owner; the reads name the reader.
    expect(seen.every((entry) => entry.headers["x-sand-owner"] === "agent:lab-dev" && entry.headers["x-sand-actor"] === ADA)).toBe(true);
  });

  test("questions: the open requests of Sand, the answer as the agent host with the person as actor, Sand's refusals", async () => {
    const store = new ConversationStore();
    const api = createApi({ registry: () => registry, authenticate: devAuthenticator(), conversations: { store, sand: client, environment: "dev" } });
    const headers = { "x-agentplane-principal": ADA, "x-agentplane-name": "Ada Lab", "x-agentplane-groups": LAB_TEAM, "content-type": "application/json" };
    const created = await api(new Request("http://local/v1/chats", { method: "POST", headers, body: JSON.stringify({ agentId: "lab", content: "Stock?", clientRequestId: "c1" }) }));
    const { conversation } = (await created.json()) as any;
    const questions = async () => ((await (await api(new Request(`http://local/v1/conversations/${conversation.id}/questions`, { headers }))).json()) as any).questions;
    // A Sand before 0.33.0 has no list of requests: no questions, and the chat works as before.
    expect(await questions()).toEqual([]);
    requests = [
      {
        id: "toolu_1",
        promptId: prompts[0]!.id,
        request: { id: "toolu_1", kind: "choice", title: "Which site?", options: ["north", "south"] },
        status: "open",
        createdAt: "2026-12-13T10:00:00.000Z",
        resolvedAt: null,
      },
    ];
    expect(await questions()).toMatchObject([{ id: "toolu_1", kind: "choice", title: "Which site?", options: ["north", "south"], turn: prompts[0]!.id }]);
    expect(seen.at(-1)).toMatchObject({ method: "GET", path: "/v1/sessions/ses_1/requests?status=open" });
    const answer = (values: string[][], clientRequestId: string) =>
      api(new Request(`http://local/v1/conversations/${conversation.id}/questions/toolu_1`, { method: "POST", headers, body: JSON.stringify({ values, clientRequestId }) }));
    const bad = await answer([["east"]], "a1");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error).toEqual({ code: "invalid_answer", message: '"east" is not an option for question 1. Change the answer and send it again.' });
    const good = await answer([["north"]], "a2");
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ answered: "toolu_1", delivered: true, parked: false });
    const post = seen.findLast((entry) => entry.method === "POST" && entry.path === "/v1/sessions/ses_1/requests/toolu_1")!;
    expect(post.body).toMatchObject({ resolution: { type: "answer", values: [["north"]] } });
    expect(post.body.clientRequestId).toMatch(/^ap-[0-9a-f]{32}$/);
    expect(post.headers).toMatchObject({ "x-sand-owner": "agent:lab-dev", "x-sand-actor": ADA });
    const again = await answer([["south"]], "a3");
    expect(again.status).toBe(409);
    expect(((await again.json()) as any).error.code).toBe("not_open");
  });

  test("a Sand refusal is a 502", async () => {
    refuse = 403;
    const api = createApi({ registry: () => registry, authenticate: devAuthenticator(), conversations: { store: new ConversationStore(), sand: client, environment: "dev" } });
    const response = await api(
      new Request("http://local/v1/chats", {
        method: "POST",
        headers: { "x-agentplane-principal": ADA, "x-agentplane-groups": LAB_TEAM, "content-type": "application/json" },
        body: JSON.stringify({ agentId: "lab", content: "x", clientRequestId: "c1" }),
      }),
    );
    expect(response.status).toBe(502);
  });
});

describe("runs on HttpSandClient: the owner headers of every call (R-7)", () => {
  const FOOTING = "service:00000000-0000-0000-0000-00000000f001";
  const PERSON_ID = "66666666-6666-6666-6666-666666666666";
  const ASKER = "user:77777777-7777-7777-7777-777777777777";
  const INPUT = { rulePackId: "b", ruleId: "readme", repoUrl: "https://github.com/acme/widgets" };

  function runsApi() {
    return createApi({
      registry: () => registry,
      authenticate: devAuthenticator(),
      conversations: { store: new ConversationStore(), sand: client, environment: "dev" },
      runs: { store: new RunStore(":memory:"), newId: () => "run_1", log: () => {} },
    });
  }
  const asFooting = { "x-agentplane-principal": FOOTING, "x-agentplane-roles": "AgentPlane.Invoke", "content-type": "application/json" };
  async function run(api: Api, body: Record<string, unknown>) {
    const response = await api(new Request("http://local/v1/runs", { method: "POST", headers: { ...asFooting, "idempotency-key": "k1" }, body: JSON.stringify(body) }));
    return (await response.json()) as any;
  }
  const read = async (api: Api) => (await (await api(new Request("http://local/v1/runs/run_1", { headers: asFooting }))).json()) as any;

  test("a person's run: x-sand-on-behalf-of, x-via and the actor on every call, never x-sand-owner; the policy has the repositories", async () => {
    const api = runsApi();
    expect((await run(api, { agent: "footing", persona: "author", input: INPUT, identity: { mode: "on-behalf-of", subject: PERSON_ID }, requestedBy: ASKER })).status).toBe("running");
    finish(prompts[0]!.id, "Working.");
    expect((await read(api)).status).toBe("running");
    finish(prompts[1]!.id, JSON.stringify({ branch: "agent/footing/readme", summary: "Added a README." }));
    expect((await read(api)).status).toBe("succeeded");
    await api.settleRuns();
    const sessionCalls = seen.filter((entry) => entry.path !== "/v1/version");
    const calls = sessionCalls.map((entry) => `${entry.method} ${entry.path.split("?")[0]}`);
    // The create, both prompts, the reads, the archive and the sandbox delete.
    expect(calls).toEqual(expect.arrayContaining(["POST /v1/sessions", "POST /v1/sessions/ses_1/prompts", "GET /v1/sessions/ses_1/items", "PATCH /v1/sessions/ses_1", "DELETE /v1/sandboxes/sbx_1"]));
    expect(calls.filter((call) => call === "POST /v1/sessions/ses_1/prompts")).toHaveLength(2);
    for (const entry of sessionCalls) {
      expect(entry.headers).toMatchObject({ "x-sand-on-behalf-of": PERSON_ID, "x-via": FOOTING, "x-sand-actor": ASKER });
      expect(entry.headers).not.toHaveProperty("x-sand-owner");
    }
    expect(sessionCalls[0]!.body.policy).toEqual({ git: "push-branch", branchPrefix: "agent/footing/", pullRequest: "draft", repositories: ["acme/widgets"] });
    expect(sessionCalls[0]!.body.questions).toEqual({ route: "off" });
  });

  test("an agent's run: x-sand-owner and x-via on every call, no x-sand-on-behalf-of, no repository list", async () => {
    const api = runsApi();
    await run(api, { agent: "footing", persona: "author", input: INPUT });
    expect((await read(api)).status).toBe("running");
    const sessionCalls = seen.filter((entry) => entry.path !== "/v1/version");
    for (const entry of sessionCalls) {
      expect(entry.headers).toMatchObject({ "x-sand-owner": "agent:footing-dev", "x-via": FOOTING, "x-sand-actor": "agent:footing-dev" });
      expect(entry.headers).not.toHaveProperty("x-sand-on-behalf-of");
    }
    expect(sessionCalls[0]!.body.policy).not.toHaveProperty("repositories");
  });

  test("Sand's grant_required becomes a run error that tells the person to grant Footing", async () => {
    refuse = 403;
    refuseCode = "grant_required";
    const body = await run(runsApi(), { agent: "footing", persona: "author", input: INPUT, identity: { mode: "on-behalf-of", subject: PERSON_ID } });
    expect(body).toMatchObject({ status: "failed", error: { code: "grant_required", retryable: true } });
    expect(body.error.message).toContain("sand services grant 00000000-0000-0000-0000-00000000f001");
  });
});
