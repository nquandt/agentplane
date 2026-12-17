import { beforeEach, describe, expect, test } from "bun:test";
import { createApi } from "../src/api.ts";
import { devAuthenticator } from "../src/auth.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { threadInstructions } from "../src/registry/instructions.ts";
import { FakeSand } from "../src/sand.ts";
import { ConversationStore } from "../src/store.ts";
import { testStores } from "./test-db.ts";
import { agentYaml, ENGINEERS, EXAMPLE, finishTurns, PERSON, POOLS, registryDir, LAB_SPONSOR, LAB_TEAM } from "./helpers.ts";

const { registry } = loadRegistry(EXAMPLE);
const OTHER = "22222222-2222-2222-2222-222222222222";

let store: ConversationStore;
let sand: FakeSand;
let api: (request: Request) => Promise<Response>;

beforeEach(async () => {
  store = (await testStores()).conversations;
  sand = new FakeSand({ identities: ["lab-dev", "platform-dev", "payments-dev"], manual: true });
  api = createApi({ registry: () => registry, authenticate: devAuthenticator(), conversations: { store, sand, environment: "dev" } });
});

interface As {
  principal?: string;
  groups?: string[];
  roles?: string[];
  chain?: string[];
}

async function call(method: string, path: string, as: As = {}, body?: unknown) {
  const headers: Record<string, string> = {
    "x-agentplane-principal": as.principal ?? `user:${PERSON}`,
    "x-agentplane-groups": (as.groups ?? []).join(","),
    "x-agentplane-roles": (as.roles ?? []).join(","),
    "x-agentplane-chain": (as.chain ?? []).join(","),
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await api(new Request(`http://local${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: response.status, body: (await response.json()) as any };
}

const team: As = { groups: [LAB_TEAM] };
const teammate: As = { principal: `user:${OTHER}`, groups: [LAB_TEAM] };

async function start(as: As = team, extra: Record<string, unknown> = {}) {
  return call("POST", "/v1/agents/lab/conversations", as, { input: "What is the status of sample 42?", clientRequestId: "r1", ...extra });
}

describe("conversations", () => {
  test("an invoker starts a conversation; Sand gets the owner identity, the actor and the persona", async () => {
    const { status, body } = await start(team, { persona: "reviewer", visibility: "team" });
    expect(status).toBe(201);
    expect(body.created).toBe(true);
    expect(body.conversation).toMatchObject({ kind: "thread", agentId: "lab", team: "lab", persona: "reviewer", visibility: "team" });
    expect(body.conversation.actors).toEqual([{ principal: `user:${PERSON}`, name: null }]);
    expect(body.conversation.sandSessionId).toBeUndefined();

    const [session] = [...sand.sessions.values()];
    expect(session!.identity).toBe("lab-dev");
    expect(session!.switchboardProfile).toBe("reviewer");
    expect(session!.labels).toEqual({ "agentplane.agent": "lab", "agentplane.kind": "thread", "agentplane.persona": "reviewer" });
    expect(session!.events.map((event) => [event.type, event.actor])).toContainEqual(["prompt.queued", `user:${PERSON}`]);
    // A thread: the agent's instructions and the thread note.
    expect(session!.instructions).toBe(threadInstructions(registry.instructions.get("lab/reviewer")));
    expect(session!.instructions).toContain("You review pull requests in the repositories of the lab team.");
    expect(session!.mcp).toEqual({ servers: { default: { gateway: "default", tools: ["github__*", "confluence__*", "azure-devops__*"] } } });
  });

  test("no persona chosen: the session gets the agent's first persona", async () => {
    const { body } = await start(team);
    expect(body.conversation.persona).toBe("reviewer");
    const [session] = [...sand.sessions.values()];
    expect(session!.labels["agentplane.persona"]).toBe("reviewer");
    expect(session!.instructions).toBe(registry.instructions.get("lab/reviewer"));
  });

  test("the gateway name is a setting; an agent with no grants gets no MCP servers", async () => {
    const root = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a"), "agents/b.yaml": agentYaml("b", "grants:\n  - { upstream: ado, maxTier: read }\n") });
    const loaded = loadRegistry(root).registry;
    const fake = new FakeSand({ delayMs: 0 });
    const local = createApi({ registry: () => loaded, authenticate: devAuthenticator(), conversations: { store: new ConversationStore(), sand: fake, environment: "dev", gateway: "switchboard" } });
    const headers = { "x-agentplane-principal": `user:${PERSON}`, "x-agentplane-groups": "00000000-0000-0000-0000-00000000b002", "content-type": "application/json" };
    for (const agentId of ["a", "b"]) {
      const response = await local(new Request("http://local/v1/chats", { method: "POST", headers, body: JSON.stringify({ agentId, content: "hi", clientRequestId: `r-${agentId}` }) }));
      expect(response.status).toBe(201);
    }
    const [a, b] = [...fake.sessions.values()];
    expect(a!.mcp).toBeUndefined();
    expect(a!.instructions).toBe('You are the agent "a" (a) of Agent Plane.\nThe a agent.\n');
    expect(b!.mcp).toEqual({ servers: { switchboard: { gateway: "switchboard", tools: ["ado__*"] } } });
  });

  test("a retry with the same clientRequestId gives the first conversation, and Sand has one session", async () => {
    const first = await start();
    const second = await start();
    expect(second.status).toBe(200);
    expect(second.body.created).toBe(false);
    expect(second.body.conversation.id).toBe(first.body.conversation.id);
    expect(sand.sessions.size).toBe(1);
  });

  test("two people with the same clientRequestId get two conversations", async () => {
    await start(team);
    await start(teammate);
    expect((await store.list()).length).toBe(2);
    expect(sand.sessions.size).toBe(2);
  });

  test("a person outside the invoke list gets 403 and Sand gets no call", async () => {
    const { status, body } = await start({ groups: [ENGINEERS] });
    expect(status).toBe(403);
    expect(body.error.code).toBe("not_in_invoke_list");
    expect(sand.sessions.size).toBe(0);
  });

  test("an unknown persona gets 400", async () => {
    const { status, body } = await start(team, { persona: "nobody" });
    expect(status).toBe(400);
    expect(body.error.code).toBe("unknown_persona");
  });

  test("a bad body gets 400", async () => {
    const { status } = await call("POST", "/v1/agents/lab/conversations", team, { input: "" });
    expect(status).toBe(400);
  });

  test("without visibility, the phase 1 path makes a chat with one member", async () => {
    const { body } = await start();
    expect(body.conversation).toMatchObject({ kind: "chat", visibility: "private", members: [{ principal: `user:${PERSON}`, name: null }] });
  });

  test("a team conversation: a teammate reads it and writes in it, and becomes an actor", async () => {
    const id = (await start(team, { visibility: "team" })).body.conversation.id;
    expect((await call("GET", `/v1/conversations/${id}`, teammate)).status).toBe(200);
    const write = await call("POST", `/v1/conversations/${id}/inputs`, teammate, { content: "@lab And sample 43?", clientRequestId: "r1" });
    expect(write.status).toBe(201);
    const again = await call("POST", `/v1/conversations/${id}/inputs`, teammate, { content: "@lab And sample 43?", clientRequestId: "r1" });
    expect(again.body.created).toBe(false);
    expect(again.body.input.sandPromptId).toBe(write.body.input.sandPromptId);

    const read = await call("GET", `/v1/conversations/${id}`, team);
    expect(read.body.conversation.actors.map((actor: any) => actor.principal)).toEqual([`user:${PERSON}`, `user:${OTHER}`]);
  });

  test("a private conversation: only members, sponsors and auditors read it; only members write in it", async () => {
    const id = (await start(team, { visibility: "private" })).body.conversation.id;
    expect((await call("GET", `/v1/conversations/${id}`, teammate)).status).toBe(404);
    expect((await call("GET", "/v1/conversations", teammate)).body.conversations).toEqual([]);

    const sponsor: As = { principal: `user:${LAB_SPONSOR}` };
    expect((await call("GET", `/v1/conversations/${id}`, sponsor)).status).toBe(200);
    expect((await call("GET", `/v1/conversations/${id}`, { principal: `user:${OTHER}`, roles: ["AgentPlane.Auditor"] })).status).toBe(200);

    const write = await call("POST", `/v1/conversations/${id}/inputs`, { ...sponsor, groups: [LAB_TEAM] }, { content: "hi", clientRequestId: "s1" });
    expect(write.status).toBe(403);
    expect(write.body.error.code).toBe("not_member");
  });

  test("an outsider cannot learn that a conversation exists", async () => {
    const id = (await start()).body.conversation.id;
    const { status } = await call("GET", `/v1/conversations/${id}`, { principal: `user:${OTHER}`, groups: [ENGINEERS] });
    expect(status).toBe(404);
  });

  test("events come from Sand's log, after a cursor", async () => {
    const id = (await start()).body.conversation.id;
    await finishTurns(sand);
    const all = await call("GET", `/v1/conversations/${id}/events`, team);
    expect(all.status).toBe(200);
    expect(all.body.events.map((event: any) => event.type)).toEqual([
      "session.created", "prompt.queued", "prompt.started", "item.upsert", "item.upsert", "item.upsert", "item.upsert", "prompt.completed",
    ]);
    const later = await call("GET", `/v1/conversations/${id}/events?after=${all.body.cursor}`, team);
    expect(later.body.events).toEqual([]);
    expect((await call("GET", `/v1/conversations/${id}/events?after=-1`, team)).status).toBe(400);
  });

  test("the store keeps no message text", async () => {
    const id = (await start()).body.conversation.id;
    expect(JSON.stringify(await store.get(id))).not.toContain("sample 42");
  });

  test("an agent with an edge starts a conversation, and reads only its own", async () => {
    const lab: As = { principal: "agent:lab", chain: [`user:${PERSON}`] };
    const created = await call("POST", "/v1/agents/platform/conversations", lab, { input: "Is the pipeline green?", clientRequestId: "a1" });
    expect(created.status).toBe(201);
    expect(created.body.conversation.visibility).toBe("private");
    expect((await call("GET", `/v1/conversations/${created.body.conversation.id}/events`, lab)).status).toBe(200);

    const other = (await start()).body.conversation.id;
    expect((await call("GET", `/v1/conversations/${other}`, lab)).status).toBe(404);
  });

  test("an agent without an edge gets 403; a second hop gets 403", async () => {
    const payments = await call("POST", "/v1/agents/platform/conversations", { principal: "agent:payments", chain: [`user:${PERSON}`] }, { input: "x", clientRequestId: "a1" });
    expect(payments.body.error.code).toBe("no_edge");
    const hop = await call("POST", "/v1/agents/platform/conversations", { principal: "agent:lab", chain: [`user:${PERSON}`, "agent:payments"] }, { input: "x", clientRequestId: "a2" });
    expect(hop.body.error.code).toBe("hop_limit");
  });

  test("a Sand refusal is a 502, and no conversation is stored", async () => {
    api = createApi({ registry: () => registry, authenticate: devAuthenticator(), conversations: { store, sand: new FakeSand({ identities: ["other"] }), environment: "dev" } });
    const { status, body } = await start();
    expect(status).toBe(502);
    expect(body.error.code).toBe("sand");
    expect(await store.list()).toEqual([]);
  });

  test("an environment that the agent does not have is a 409", async () => {
    api = createApi({ registry: () => registry, authenticate: devAuthenticator(), conversations: { store, sand, environment: "prod" } });
    const { status, body } = await start();
    expect(status).toBe(409);
    expect(body.error.code).toBe("no_environment");
  });

  test("without conversations configured, the paths answer 503", async () => {
    api = createApi({ registry: () => registry, authenticate: devAuthenticator() });
    expect((await start()).status).toBe(503);
    expect((await call("GET", "/v1/conversations", team)).status).toBe(503);
  });
});

describe("store", () => {
  test("a file database keeps the records", async () => {
    const path = `${require("node:os").tmpdir()}/agentplane-${crypto.randomUUID()}.db`;
    const first = new ConversationStore(path);
    const made = await first.create({
      agentId: "lab", persona: null, environment: "dev", visibility: "team", title: "t", createdBy: "user:a",
      clientRequestId: "r", sandSandboxId: "sbx", sandSessionId: "ses",
    });
    await first.close();
    const second = new ConversationStore(path);
    expect((await second.get(made.id))?.actors).toEqual(["user:a"]);
    await second.close();
  });
});

describe("version", () => {
  test("GET /v1/version needs no sign-in and names what it needs from Sand and its features", async () => {
    const versioned = createApi({ registry: () => registry, authenticate: devAuthenticator(), version: "v9.9.9" });
    const response = await versioned(new Request("http://local/v1/version"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      version: "v9.9.9",
      api: 1,
      requires: { sand: { version: ">=0.23.0", api: 1, questions: ">=0.33.0" } },
      features: ["orchestra.projects"],
    });
  });
});
