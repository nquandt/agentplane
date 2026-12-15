import { describe, expect, test } from "bun:test";
import { dehydrate, QueryClient } from "@tanstack/react-query";
import type { MessagesPage } from "./api.ts";
import {
  hasSecret,
  mergeActivity,
  mergeMessages,
  mergePage,
  peopleIn,
  removeConversation,
  shouldPersistQuery,
  upsertConversation,
  withMember,
  withoutMember,
  withoutQuestion,
  withSentMessage,
} from "./cache.ts";
import { personName } from "./hooks.ts";
import { createQueryClient } from "./query-client.ts";
import { keys } from "./query-keys.ts";
import type { Activity, Conversation, Message, Question } from "./types.ts";

const conv = (id: string, lastActivityAt: string, extra: Partial<Conversation> = {}): Conversation => ({
  id,
  kind: "chat",
  agentId: "lab",
  team: "team-a",
  persona: null,
  visibility: "private",
  title: `Chat ${id}`,
  createdBy: { principal: "user:1", name: "Ann" },
  createdAt: "2026-12-15T09:00:00.000Z",
  lastActivityAt,
  members: [{ principal: "user:1", name: "Ann" }],
  actors: [],
  status: "idle",
  ...extra,
});
const msg = (id: string, seq: number, text = id, extra: Partial<Message> = {}): Message => ({
  id,
  seq,
  at: `2026-12-15T10:00:${String(seq).padStart(2, "0")}.000Z`,
  author: { kind: "person", principal: "user:1", name: "Ann" },
  text,
  ...extra,
});
const act = (id: string, seq: number, status: Activity["status"] = "running"): Activity =>
  ({ id, seq, status, turn: "p1", tool: "read", at: "2026-12-15T10:00:00.000Z" }) as unknown as Activity;
const question = (id: string): Question =>
  ({ id, turn: "p1", kind: "question", title: id, options: [], allowOther: true, questions: [], form: null, createdAt: "2026-12-15T10:00:00.000Z" }) as Question;
const page = (extra: Partial<MessagesPage> = {}): MessagesPage => ({ messages: [], cursor: 0, conversation: conv("c1", "2026-12-15T10:00:00.000Z"), ...extra });

describe("the merge of the long poll into a timeline", () => {
  test("messages: by ID, in seq order; a message that comes again replaces the one before", () => {
    const merged = mergeMessages([msg("a", 1), msg("c", 3)], [msg("b", 2), msg("a", 1, "edited")]);
    expect(merged.map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(merged[0]!.text).toBe("edited");
  });

  test("no new messages: the same array (no new render)", () => {
    const current = [msg("a", 1)];
    expect(mergeMessages(current, [])).toBe(current);
  });

  test("activity: a newer seq of an entry replaces it, an older one does not", () => {
    const current = [act("t1", 5, "running")];
    expect(mergeActivity(current, [act("t1", 7, "ok")])[0]!.status).toBe("ok");
    expect(mergeActivity(current, [act("t1", 3, "error")])[0]!.status).toBe("running");
    expect(mergeActivity(current, undefined)).toBe(current);
  });

  test("the first page makes the timeline", () => {
    const t = mergePage(undefined, page({ messages: [msg("a", 1), msg("b", 2)], cursor: 2, questions: [question("q1")] }));
    expect(t.messages.map((m) => m.id)).toEqual(["a", "b"]);
    expect(t.cursor).toBe(2);
    expect(t.turn).toBeNull();
    expect(t.questions.map((q) => q.id)).toEqual(["q1"]);
  });

  test("a later page adds messages, keeps the turn when it has none, and replaces the questions", () => {
    const first = mergePage(undefined, page({ messages: [msg("a", 1)], cursor: 1, turn: { phase: "working", promptId: "p1", error: null, stoppedBy: null }, questions: [question("q1")] }));
    const next = mergePage(first, page({ messages: [msg("b", 2)], cursor: 2 }));
    expect(next.messages.map((m) => m.id)).toEqual(["a", "b"]);
    expect(next.turn?.phase).toBe("working");
    // Each page has all open questions: none in the page is none open.
    expect(next.questions).toEqual([]);
  });

  test("the cursor never goes back, and follows the last message when the page's cursor is behind", () => {
    const first = mergePage(undefined, page({ messages: [msg("a", 5)], cursor: 5 }));
    expect(mergePage(first, page({ cursor: 3 })).cursor).toBe(5);
    expect(mergePage(first, page({ messages: [msg("b", 9)], cursor: 0 })).cursor).toBe(9);
  });

  test("my sent message goes in, and a message that starts a turn makes the conversation work", () => {
    const t = mergePage(undefined, page({ messages: [msg("a", 1)], cursor: 1 }));
    const sent = withSentMessage(t, msg("b", 2, "hi", { status: "working" }));
    expect(sent.messages.map((m) => m.id)).toEqual(["a", "b"]);
    expect(sent.conversation.status).toBe("working");
    expect(sent.conversation.lastActivityAt).toBe(msg("b", 2).at);
    // A thread message without a mention starts no turn: the status stays.
    expect(withSentMessage(t, msg("c", 3, "no mention")).conversation.status).toBe("idle");
  });

  test("an answered question leaves the timeline", () => {
    const t = mergePage(undefined, page({ questions: [question("q1"), question("q2")] }));
    expect(withoutQuestion(t, "q1").questions.map((q) => q.id)).toEqual(["q2"]);
  });
});

describe("a changed conversation in a list", () => {
  test("goes to its place by the last activity, newest first, and is not there twice", () => {
    const list = [conv("a", "2026-12-15T10:03:00.000Z"), conv("b", "2026-12-15T10:02:00.000Z"), conv("c", "2026-12-15T10:01:00.000Z")];
    const next = upsertConversation(list, conv("c", "2026-12-15T10:05:00.000Z"));
    expect(next.map((c) => c.id)).toEqual(["c", "a", "b"]);
    expect(upsertConversation(list, conv("d", "2026-12-15T10:00:00.000Z")).map((c) => c.id)).toEqual(["a", "b", "c", "d"]);
    // The list given is not changed.
    expect(list.map((c) => c.id)).toEqual(["a", "b", "c"]);
  });

  test("a new one with the same time as another comes first", () => {
    const list = [conv("a", "2026-12-15T10:00:00.000Z")];
    expect(upsertConversation(list, conv("b", "2026-12-15T10:00:00.000Z")).map((c) => c.id)).toEqual(["b", "a"]);
  });

  test("leaves the list", () => {
    expect(removeConversation([conv("a", "x"), conv("b", "y")], "a").map((c) => c.id)).toEqual(["b"]);
  });

  test("members: added once, removed by principal", () => {
    const c = conv("a", "x");
    const added = withMember(c, { principal: "user:2", name: "Ben" });
    expect(added.members.map((m) => m.principal)).toEqual(["user:1", "user:2"]);
    expect(withMember(added, { principal: "user:2", name: "Ben" })).toBe(added);
    expect(withoutMember(added, "user:1").members.map((m) => m.principal)).toEqual(["user:2"]);
  });
});

describe("the names of people in answers", () => {
  test("finds each object with a principal and a name, at any depth", () => {
    const found = peopleIn({ conversation: conv("a", "x", { actors: [{ principal: "user:3", name: "Cleo" }] }), messages: [msg("m", 1)] });
    expect(found).toContainEqual({ principal: "user:1", name: "Ann" });
    expect(found).toContainEqual({ principal: "user:3", name: "Cleo" });
    expect(peopleIn({ principal: "user:4", name: null })).toEqual([]);
    expect(peopleIn("text")).toEqual([]);
  });

  test("an answer written into the cache gives its names to personName", () => {
    const client = createQueryClient();
    client.setQueryData(keys.chats(), [conv("a", "x", { members: [{ principal: "user:77", name: "Dora" }] })]);
    expect(personName("user:77")).toBe("Dora");
  });
});

describe("the persistence filter", () => {
  const ok = (queryKey: readonly unknown[], data: unknown) => ({ queryKey, state: { status: "success", data } });

  test("keeps a successful answer of a known resource", () => {
    expect(shouldPersistQuery(ok(keys.chats(), [conv("a", "x")]))).toBe(true);
    expect(shouldPersistQuery(ok(keys.timeline("c1"), mergePage(undefined, page())))).toBe(true);
    expect(shouldPersistQuery(ok(keys.agent("lab"), { agent: { id: "lab" } }))).toBe(true);
    expect(shouldPersistQuery(ok(keys.people(), [{ principal: "user:1", name: "Ann" }]))).toBe(true);
  });

  test("not a pending or failed query, an unknown resource, or a search of people", () => {
    expect(shouldPersistQuery({ queryKey: keys.chats(), state: { status: "pending", data: undefined } })).toBe(false);
    expect(shouldPersistQuery({ queryKey: keys.chats(), state: { status: "error", data: undefined } })).toBe(false);
    expect(shouldPersistQuery(ok(["config"], {}))).toBe(false);
    expect(shouldPersistQuery(ok(["token"], "x"))).toBe(false);
    expect(shouldPersistQuery(ok([42], {}))).toBe(false);
    expect(shouldPersistQuery(ok(keys.people("ann"), []))).toBe(false);
  });

  test("never an answer with a secret or a token, at any depth", () => {
    expect(shouldPersistQuery(ok(keys.me(), { principal: "user:1", accessToken: "abc" }))).toBe(false);
    expect(shouldPersistQuery(ok(keys.run("r1"), { session: { access_token: "abc" } }))).toBe(false);
    expect(shouldPersistQuery(ok(keys.agent("a"), { headers: { Authorization: "x" } }))).toBe(false);
    expect(shouldPersistQuery(ok(keys.agent("a"), { mcp: [{ clientSecret: "s" }] }))).toBe(false);
    expect(shouldPersistQuery(ok(keys.agent("a"), { note: "Bearer abc.def" }))).toBe(false);
    expect(shouldPersistQuery(ok(keys.agent("a"), { value: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln" }))).toBe(false);
  });

  test("a run's usage counts tokens: that is no secret", () => {
    expect(hasSecret({ usage: { inputTokens: 10, outputTokens: 20 } })).toBe(false);
    // An empty secret field holds nothing.
    expect(hasSecret({ token: null, password: "" })).toBe(false);
  });

  test("dehydrate with the filter writes only the allowed queries", () => {
    const client = new QueryClient();
    client.setQueryData(keys.chats(), [conv("a", "x")]);
    client.setQueryData(keys.people("ann"), []);
    client.setQueryData(keys.me(), { principal: "user:1", idToken: "eyJ" });
    client.setQueryData(["config"], { auth: "dev" });
    const state = dehydrate(client, { shouldDehydrateQuery: shouldPersistQuery, shouldDehydrateMutation: () => false });
    expect(state.queries.map((q) => q.queryKey)).toEqual([["chats"]]);
    expect(state.mutations).toEqual([]);
  });
});
