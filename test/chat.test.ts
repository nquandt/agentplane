import { beforeEach, describe, expect, test } from "bun:test";
import { createApi, type ClientConfig } from "../src/api.ts";
import { devAuthenticator } from "../src/auth.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { FakeSand } from "../src/sand.ts";
import { ConversationStore } from "../src/store.ts";
import { ENGINEERS, EXAMPLE, finishTurns, PERSON, LAB_SPONSOR, LAB_TEAM } from "./helpers.ts";

const { registry } = loadRegistry(EXAMPLE);
const BEN = "user:22222222-2222-2222-2222-222222222222";
const OLGA = "user:33333333-3333-3333-3333-333333333333";
const ADA = `user:${PERSON}`;

interface As {
  principal: string;
  name?: string;
  groups?: string[];
  roles?: string[];
}
const ada: As = { principal: ADA, name: "Ada Lab", groups: [LAB_TEAM, ENGINEERS] };
const ben: As = { principal: BEN, name: "Ben Lab", groups: [LAB_TEAM] };
const olga: As = { principal: OLGA, name: "Olga Outsider", groups: ["00000000-0000-0000-0000-00000000b003"] };
const sponsor: As = { principal: `user:${LAB_SPONSOR}`, name: "Sam Sponsor", groups: [ENGINEERS] };

let store: ConversationStore;
let sand: FakeSand;
let api: (request: Request) => Promise<Response>;
const config: ClientConfig = { auth: "dev", devPeople: [{ principal: ADA, name: "Ada Lab", groups: [LAB_TEAM], roles: [] }] };

// The store's clock: the real time and a skew that a test moves on (no test waits on a timer).
let skew = 0;
const later = (ms: number) => {
  skew += ms;
};

/** The fake Sand is manual: a turn runs until the test ends it with `finishTurns` (or the interrupt). */
function setup(answer?: ConstructorParameters<typeof FakeSand>[0] extends infer T ? (T extends { answer?: infer A } ? A : never) : never) {
  skew = 0;
  store = new ConversationStore(":memory:", { now: () => new Date(Date.now() + skew) });
  sand = new FakeSand({ manual: true, answer });
  api = createApi({ registry: () => registry, authenticate: devAuthenticator(), config, conversations: { store, sand, environment: "dev" } });
}
beforeEach(() => setup());

async function call(method: string, path: string, as: As, body?: unknown, signal?: AbortSignal) {
  const headers: Record<string, string> = {
    "x-agentplane-principal": as.principal,
    "x-agentplane-groups": (as.groups ?? []).join(","),
    "x-agentplane-roles": (as.roles ?? []).join(","),
  };
  if (as.name) headers["x-agentplane-name"] = encodeURIComponent(as.name);
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await api(new Request(`http://local${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal }));
  return { status: response.status, headers: response.headers, body: (await response.json()) as any };
}

const signIn = (...people: As[]) => Promise.all(people.map((as) => call("GET", "/v1/me", as)));

/** Until a long poll waits on the turn in the fake Sand (a listener of the session): yield to the event loop. */
async function waitingOnSand() {
  while (![...sand.sessions.values()].some((session) => session.listeners.size > 0)) await new Promise((resolve) => setImmediate(resolve));
}

async function newChat(as: As = ada, extra: Record<string, unknown> = {}) {
  return call("POST", "/v1/chats", as, { agentId: "lab", content: "What is the status of sample 42?", clientRequestId: "c1", ...extra });
}

describe("sign-in and people", () => {
  test("/config.json needs no sign-in", async () => {
    const response = await api(new Request("http://local/config.json"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(config);
  });

  test("/v1/me gives the name from the header", async () => {
    const { body } = await call("GET", "/v1/me", { ...ada, name: "Åda Süpply" });
    expect(body).toEqual({ principal: ADA, name: "Åda Süpply", groups: [LAB_TEAM, ENGINEERS], roles: [] });
  });

  test("/v1/people lists the people who signed in, and finds by a part of the name", async () => {
    await signIn(ada, ben);
    const all = await call("GET", "/v1/people", olga);
    expect(all.body.people.map((p: any) => p.name)).toEqual(["Ada Lab", "Ben Lab", "Olga Outsider"]);
    const found = await call("GET", "/v1/people?q=ben", ada);
    expect(found.body.people).toEqual([{ principal: BEN, name: "Ben Lab" }]);
  });

  test("an API answer has nosniff", async () => {
    const { headers } = await call("GET", "/v1/me", ada);
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("chats", () => {
  test("a person makes a chat with members; the answer has names and the status", async () => {
    await signIn(ben);
    const { status, body } = await newChat(ada, { members: [BEN] });
    expect(status).toBe(201);
    expect(body.created).toBe(true);
    expect(body.conversation).toMatchObject({
      kind: "chat",
      agentId: "lab",
      team: "lab",
      visibility: "private",
      title: "Chat with Lab",
      createdBy: { principal: ADA, name: "Ada Lab" },
      members: [{ principal: ADA, name: "Ada Lab" }, { principal: BEN, name: "Ben Lab" }],
      actors: [{ principal: ADA, name: "Ada Lab" }],
      status: "working",
    });
    expect(body.conversation.sandSessionId).toBeUndefined();
  });

  test("a retry with the same clientRequestId gives the first chat, and Sand has one session", async () => {
    const first = await newChat();
    const second = await newChat();
    expect(second.body.created).toBe(false);
    expect(second.body.conversation.id).toBe(first.body.conversation.id);
    expect(sand.sessions.size).toBe(1);
    const thread = await call("POST", "/v1/rooms/lab/threads", ada, { agentId: "lab", content: "x", clientRequestId: "c1" });
    expect(thread.status).toBe(409);
  });

  test("a member must be able to invoke the agent, and must have signed in once", async () => {
    await signIn(olga);
    expect((await newChat(ada, { members: [OLGA] })).body.error.code).toBe("member_cannot_invoke");
    expect((await newChat(ada, { members: ["user:44444444-4444-4444-4444-444444444444"], clientRequestId: "c2" })).body.error.code).toBe("member_cannot_invoke");
    expect((await newChat(ada, { members: ["agent:payments"], clientRequestId: "c3" })).status).toBe(400);
    expect(sand.sessions.size).toBe(0);
  });

  test("an outsider cannot make a chat", async () => {
    const { status, body } = await newChat(olga);
    expect(status).toBe(403);
    expect(body.error.code).toBe("not_in_invoke_list");
  });

  test("GET /v1/chats: only the chats where the caller is a member, newest activity first", async () => {
    await signIn(ben);
    const one = (await newChat(ada, { clientRequestId: "one" })).body.conversation.id;
    const two = (await newChat(ada, { clientRequestId: "two", members: [BEN] })).body.conversation.id;
    // A later time: times in the same millisecond sort by row.
    later(1000);
    await call("POST", `/v1/conversations/${one}/messages`, ada, { content: "again", clientRequestId: "m1" });
    expect((await call("GET", "/v1/chats", ada)).body.chats.map((c: any) => c.id)).toEqual([one, two]);
    expect((await call("GET", "/v1/chats", ben)).body.chats.map((c: any) => c.id)).toEqual([two]);
    expect((await call("GET", "/v1/chats", sponsor)).body.chats).toEqual([]);
  });

  test("members: a member adds; a member removes self; the creator removes anyone", async () => {
    await signIn(ben, olga);
    const id = (await newChat()).body.conversation.id;
    expect((await call("GET", `/v1/conversations/${id}`, ben)).status).toBe(404);

    const added = await call("POST", `/v1/chats/${id}/members`, ada, { principal: BEN });
    expect(added.status).toBe(200);
    expect(added.body.conversation.members.map((m: any) => m.principal)).toEqual([ADA, BEN]);
    expect((await call("GET", `/v1/conversations/${id}`, ben)).status).toBe(200);

    expect((await call("POST", `/v1/chats/${id}/members`, ada, { principal: OLGA })).body.error.code).toBe("member_cannot_invoke");
    expect((await call("POST", `/v1/chats/${id}/members`, olga, { principal: OLGA })).status).toBe(404);
    expect((await call("POST", `/v1/chats/${id}/members`, sponsor, { principal: BEN })).body.error.code).toBe("not_member");

    expect((await call("DELETE", `/v1/chats/${id}/members/${encodeURIComponent(ADA)}`, ben)).body.error.code).toBe("not_allowed");
    const left = await call("DELETE", `/v1/chats/${id}/members/${encodeURIComponent(BEN)}`, ben);
    expect(left.body.conversation.members.map((m: any) => m.principal)).toEqual([ADA]);
    expect((await call("GET", `/v1/conversations/${id}`, ben)).status).toBe(404);

    await call("POST", `/v1/chats/${id}/members`, ada, { principal: BEN });
    const removed = await call("DELETE", `/v1/chats/${id}/members/${encodeURIComponent(BEN)}`, ada);
    expect(removed.body.conversation.members.map((m: any) => m.principal)).toEqual([ADA]);
  });

  test("a sponsor and an auditor read a chat; they do not write in it", async () => {
    const id = (await newChat()).body.conversation.id;
    expect((await call("GET", `/v1/conversations/${id}/messages`, sponsor)).status).toBe(200);
    const auditor: As = { principal: OLGA, roles: ["AgentPlane.Auditor"], groups: [LAB_TEAM] };
    expect((await call("GET", `/v1/conversations/${id}`, auditor)).status).toBe(200);
    expect((await call("POST", `/v1/conversations/${id}/messages`, auditor, { content: "hi", clientRequestId: "a1" })).body.error.code).toBe("not_member");
  });
});

describe("messages", () => {
  test("the second member sends; the long poll gives the messages from Sand's transcript", async () => {
    await signIn(ada, ben);
    const id = (await newChat(ada, { members: [BEN] })).body.conversation.id;
    const sent = await call("POST", `/v1/conversations/${id}/messages`, ben, { content: "And part **43**?", clientRequestId: "m1" });
    expect(sent.status).toBe(201);
    expect(sent.body.created).toBe(true);
    expect(sent.body.message).toMatchObject({ author: { kind: "person", principal: BEN, name: "Ben Lab" }, text: "And part **43**?", status: "working" });

    const again = await call("POST", `/v1/conversations/${id}/messages`, ben, { content: "And part **43**?", clientRequestId: "m1" });
    expect(again.status).toBe(200);
    expect(again.body.created).toBe(false);
    expect(again.body.message.id).toBe(sent.body.message.id);

    // End both turns, then read until the conversation is idle.
    await finishTurns(sand);
    let cursor = 0;
    const all: any[] = [];
    for (let i = 0; i < 10; i++) {
      const page = await call("GET", `/v1/conversations/${id}/messages?after=${cursor}&wait=5`, ada);
      expect(page.status).toBe(200);
      for (const message of page.body.messages) {
        const at = all.findIndex((m) => m.id === message.id);
        if (at >= 0) all[at] = message;
        else all.push(message);
      }
      cursor = page.body.cursor;
      if (page.body.conversation.status === "idle") break;
    }
    const agents = all.filter((m) => m.author.kind === "agent");
    const people = all.filter((m) => m.author.kind === "person");
    expect(people.map((m) => [m.author.name, m.text])).toEqual([
      ["Ada Lab", "What is the status of sample 42?"],
      ["Ben Lab", "And part **43**?"],
    ]);
    expect(people.find((m) => m.author.principal === BEN).id).toBe(sent.body.message.id);
    expect(agents.length).toBe(2);
    expect(agents[0].author).toEqual({ kind: "agent", agentId: "lab", displayName: "Lab" });
    expect(agents[1].text).toContain("Ben Lab");
    expect(all.every((m) => typeof m.at === "string" && Number.isInteger(m.seq))).toBe(true);
    // Tool calls are not messages.
    expect(all.length).toBe(4);

    const full = await call("GET", `/v1/conversations/${id}/messages`, ben);
    expect(full.body.messages.map((m: any) => m.seq)).toEqual([...full.body.messages.map((m: any) => m.seq)].sort((a: number, b: number) => a - b));
    expect(full.body.messages.filter((m: any) => m.author.kind === "person").every((m: any) => m.status === "done")).toBe(true);
    expect(full.body.conversation).toMatchObject({ status: "idle", actors: [{ principal: ADA, name: "Ada Lab" }, { principal: BEN, name: "Ben Lab" }] });
  });

  test("a long poll answers at a change of the status, also with no new message", async () => {
    setup(() => null);
    const id = (await newChat()).body.conversation.id;
    const first = await call("GET", `/v1/conversations/${id}/messages`, ada);
    expect(first.body.conversation.status).toBe("working");
    const poll = call("GET", `/v1/conversations/${id}/messages?after=${first.body.cursor}&wait=20`, ada);
    await waitingOnSand();
    await finishTurns(sand);
    // The poll answers at the failure, long before its wait of 20 s (the test's time limit is 5 s).
    const page = await poll;
    expect(page.body.messages).toEqual([]);
    expect(page.body.conversation.status).toBe("failed");
  });

  test("a long poll with no new message ends at the wait", async () => {
    const id = (await newChat()).body.conversation.id;
    await finishTurns(sand);
    const first = await call("GET", `/v1/conversations/${id}/messages`, ada);
    const started = Date.now();
    const page = await call("GET", `/v1/conversations/${id}/messages?after=${first.body.cursor}&wait=1`, ada);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(page.body.messages).toEqual([]);
    expect(page.body.cursor).toBe(first.body.cursor);
  });

  test("a long poll ends when another member sends", async () => {
    await signIn(ben);
    const id = (await newChat(ada, { members: [BEN] })).body.conversation.id;
    const first = await call("GET", `/v1/conversations/${id}/messages`, ada);
    const poll = call("GET", `/v1/conversations/${id}/messages?after=${first.body.cursor}&wait=20`, ada);
    await waitingOnSand();
    await call("POST", `/v1/conversations/${id}/messages`, ben, { content: "me too", clientRequestId: "m1" });
    // The poll answers at the message, long before its wait of 20 s (the test's time limit is 5 s).
    const page = await poll;
    expect(page.body.messages.map((m: any) => [m.text, m.status])).toEqual([["me too", "working"]]);
  });

  test("a failed turn: the person's message and the conversation are failed", async () => {
    setup(() => null);
    const id = (await newChat()).body.conversation.id;
    await finishTurns(sand);
    const page = await call("GET", `/v1/conversations/${id}/messages`, ada);
    expect(page.body.conversation.status).toBe("failed");
    expect(page.body.messages.map((m: any) => m.status)).toEqual(["failed"]);
  });

  test("bad after and wait values get 400", async () => {
    const id = (await newChat()).body.conversation.id;
    expect((await call("GET", `/v1/conversations/${id}/messages?after=-1`, ada)).status).toBe(400);
    expect((await call("GET", `/v1/conversations/${id}/messages?wait=26`, ada)).status).toBe(400);
  });

  test("the store keeps no message text", async () => {
    const id = (await newChat()).body.conversation.id;
    await finishTurns(sand);
    await call("GET", `/v1/conversations/${id}/messages`, ada);
    expect(JSON.stringify(store.get(id))).not.toContain("sample 42");
    expect(JSON.stringify(store.inputsByPrompt(id).values().toArray())).not.toContain("sample 42");
  });
});

describe("rooms and threads", () => {
  test("GET /v1/rooms: the teams with an agent that the caller may invoke", async () => {
    const rooms = (await call("GET", "/v1/rooms", ada)).body.rooms;
    expect(rooms.map((room: any) => [room.team, room.agents.map((agent: any) => agent.id)])).toEqual([
      ["lab", ["lab"]],
      ["platform", ["platform"]],
    ]);
    expect((await call("GET", "/v1/rooms", ben)).body.rooms.map((room: any) => room.team)).toEqual(["lab"]);
  });

  test("a thread is readable and writable by the invokers; an outsider gets 404", async () => {
    const created = await call("POST", "/v1/rooms/lab/threads", ada, { agentId: "lab", content: "Stock report?", clientRequestId: "t1", title: "Stock" });
    expect(created.status).toBe(201);
    expect(created.body.conversation).toMatchObject({ kind: "thread", team: "lab", visibility: "team", title: "Stock", members: [] });
    const id = created.body.conversation.id;

    expect((await call("GET", "/v1/rooms/lab/threads", ben)).body.threads.map((t: any) => t.id)).toEqual([id]);
    expect((await call("POST", `/v1/conversations/${id}/messages`, ben, { content: "+1", clientRequestId: "b1" })).status).toBe(201);
    expect((await call("GET", "/v1/rooms/lab/threads", olga)).body.threads).toEqual([]);
    expect((await call("GET", `/v1/conversations/${id}`, olga)).status).toBe(404);
  });

  test("an agent of another room gets 400; an unknown room gets 404", async () => {
    expect((await call("POST", "/v1/rooms/lab/threads", ada, { agentId: "platform", content: "x", clientRequestId: "t1" })).body.error.code).toBe("wrong_room");
    expect((await call("GET", "/v1/rooms/nobody/threads", ada)).status).toBe(404);
  });
});

describe("store", () => {
  test("a phase 1 database opens: private conversations become chats with their actors as members", () => {
    const path = `${require("node:os").tmpdir()}/agentplane-${crypto.randomUUID()}.db`;
    const { Database } = require("bun:sqlite");
    const old = new Database(path, { create: true });
    old.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, persona TEXT, environment TEXT NOT NULL,
        visibility TEXT NOT NULL CHECK (visibility IN ('team', 'private')), title TEXT NOT NULL, created_by TEXT NOT NULL,
        created_at TEXT NOT NULL, create_request_id TEXT NOT NULL, sand_sandbox_id TEXT NOT NULL, sand_session_id TEXT NOT NULL,
        UNIQUE (created_by, create_request_id));
      CREATE TABLE conversation_actors (conversation_id TEXT NOT NULL REFERENCES conversations (id), principal TEXT NOT NULL,
        first_at TEXT NOT NULL, PRIMARY KEY (conversation_id, principal));
      CREATE TABLE inputs (conversation_id TEXT NOT NULL REFERENCES conversations (id), actor TEXT NOT NULL,
        client_request_id TEXT NOT NULL, sand_prompt_id TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, actor, client_request_id));
      INSERT INTO conversations VALUES ('cnv_p', 'lab', NULL, 'dev', 'private', 'p', 'user:a', '2026-01-01T00:00:00Z', 'r1', 'sbx', 'ses');
      INSERT INTO conversations VALUES ('cnv_t', 'lab', NULL, 'dev', 'team', 't', 'user:a', '2026-01-02T00:00:00Z', 'r2', 'sbx', 'ses2');
      INSERT INTO conversation_actors VALUES ('cnv_p', 'user:a', '2026-01-01T00:00:00Z'), ('cnv_p', 'user:b', '2026-01-01T00:01:00Z');
    `);
    old.close();
    const store = new ConversationStore(path, { journal: "delete" });
    store.fillTeams((agentId) => (agentId === "lab" ? "lab" : undefined));
    expect(store.get("cnv_p")).toMatchObject({ kind: "chat", team: "lab", members: ["user:a", "user:b"], lastActivityAt: "2026-01-01T00:00:00Z", status: "idle" });
    expect(store.get("cnv_t")).toMatchObject({ kind: "thread", team: "lab", members: [] });
    store.close();
    // A second open changes nothing.
    const again = new ConversationStore(path, { journal: "delete" });
    expect(again.get("cnv_p")?.members).toEqual(["user:a", "user:b"]);
    again.close();
  });

  test("the journal mode is wal or delete", () => {
    const path = `${require("node:os").tmpdir()}/agentplane-${crypto.randomUUID()}.db`;
    const store = new ConversationStore(path, { journal: "delete" });
    store.close();
    const { Database } = require("bun:sqlite");
    const db = new Database(path);
    expect(db.query("PRAGMA journal_mode").get().journal_mode).toBe("delete");
    db.close();
    expect(() => new ConversationStore(":memory:", { journal: "memory" as any })).toThrow();
  });
});

describe("the page of an agent", () => {
  test("names of the sponsors who signed in, and the environment of this deployment", async () => {
    await signIn(sponsor);
    const { status, body } = await call("GET", "/v1/agents/lab", ada);
    expect(status).toBe(200);
    expect(body.agent.sponsors).toEqual([{ principal: `user:${LAB_SPONSOR}`, name: "Sam Sponsor" }]);
    expect(body.agent.environments[0]).toMatchObject({ name: "dev", current: true });
    expect((await call("GET", "/v1/agents/nobody", ada)).status).toBe(404);
  });
});

describe("the agent's work in a conversation", () => {
  async function untilIdle(id: string, as: As = ada) {
    let cursor = 0;
    const activity = new Map<string, any>();
    const seen: string[] = [];
    for (let i = 0; i < 20; i++) {
      const page = await call("GET", `/v1/conversations/${id}/messages?after=${cursor}&wait=5`, as);
      expect(page.status).toBe(200);
      for (const entry of page.body.activity) {
        activity.set(entry.id, entry);
        seen.push(`${entry.id}:${entry.status}`);
      }
      cursor = page.body.cursor;
      if (page.body.conversation.status !== "working") return { activity: [...activity.values()], seen, page };
    }
    throw new Error("the turn did not end");
  }

  test("tool calls by turn, with status and duration; a failed gateway tool shows its error", async () => {
    const created = await newChat(ada, { content: "Ask GitHub who I am" });
    const id = created.body.conversation.id;
    // A read while the tool runs, then the turn ends 150 ms later by the store's clock.
    const running = await call("GET", `/v1/conversations/${id}/messages`, ada);
    expect(running.body.activity.find((entry: any) => entry.name === "read")).toMatchObject({ status: "running" });
    later(150);
    await finishTurns(sand);
    const { activity, seen } = await untilIdle(id);
    const turn = activity[0].turn;
    expect(typeof turn).toBe("string");
    const read = activity.find((entry) => entry.name === "read");
    expect(read).toMatchObject({ kind: "tool", status: "ok", turn, input: "README.md", error: null });
    expect(read.durationMs).toBeGreaterThanOrEqual(150);
    const github = activity.find((entry) => entry.name === "github__get_me");
    expect(github).toMatchObject({ kind: "tool", status: "error", turn, error: "no tool github__get_me" });

    // A full read later: the same entries and the same times.
    const full = await call("GET", `/v1/conversations/${id}/messages`, ada);
    expect(full.body.activity.find((entry: any) => entry.id === read.id)).toEqual(read);
    expect(full.body.messages.find((m: any) => m.author.kind === "agent").turn).toBe(turn);
    expect(full.body.messages.find((m: any) => m.author.kind === "person").id).toBe(`u_${turn}`);
  });

  test("only readers see it", async () => {
    const id = (await newChat()).body.conversation.id;
    expect((await call("GET", `/v1/conversations/${id}/messages`, olga)).status).toBe(404);
  });
});

describe("stop a running turn", () => {
  test("a member stops it; the turn is stopped, the running tool canceled", async () => {
    await signIn(ben, sponsor);
    const id = (await newChat(ada, { members: [BEN] })).body.conversation.id;
    const first = await call("GET", `/v1/conversations/${id}/messages`, ada);
    expect(first.body.turn).toMatchObject({ phase: "working", error: null });
    const promptId = first.body.turn.promptId;

    expect((await call("POST", `/v1/conversations/${id}/interrupt`, olga)).status).toBe(404);
    const reader = await call("POST", `/v1/conversations/${id}/interrupt`, sponsor);
    expect(reader.status).toBe(403);

    const stopped = await call("POST", `/v1/conversations/${id}/interrupt`, ben, { clientRequestId: "stop-1" });
    expect(stopped.status).toBe(200);
    expect(stopped.body).toEqual({ interrupted: true, promptId });

    const page = await call("GET", `/v1/conversations/${id}/messages`, ada);
    expect(page.body.conversation.status).toBe("idle");
    expect(page.body.turn).toEqual({ phase: "stopped", promptId, error: null, stoppedBy: BEN });
    expect(page.body.messages.find((m: any) => m.id === `u_${promptId}`).status).toBe("stopped");
    expect(page.body.activity.find((a: any) => a.name === "read").status).toBe("canceled");

    const again = await call("POST", `/v1/conversations/${id}/interrupt`, ada);
    expect([again.status, again.body.error.code]).toEqual([409, "not_working"]);

    // A new message starts a new turn.
    await call("POST", `/v1/conversations/${id}/messages`, ada, { content: "Again", clientRequestId: "m2" });
    expect((await call("GET", `/v1/conversations/${id}/messages`, ada)).body.turn.phase).toBe("working");
  });

  test("a failed turn says why", async () => {
    setup(() => null);
    const id = (await newChat()).body.conversation.id;
    await finishTurns(sand);
    const page = await call("GET", `/v1/conversations/${id}/messages`, ada);
    expect(page.body.conversation.status).toBe("failed");
    expect(page.body.turn).toMatchObject({ phase: "failed", error: "the fake turn failed" });
  });
});
