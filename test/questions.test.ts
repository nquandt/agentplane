import { beforeEach, describe, expect, test } from "bun:test";
import { createApi } from "../src/api.ts";
import { devAuthenticator } from "../src/auth.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { checkAnswer, FakeSand } from "../src/sand.ts";
import type { ConversationStore } from "../src/store.ts";
import { testStores } from "./test-db.ts";
import { ENGINEERS, EXAMPLE, finishTurns, LAB_SPONSOR, LAB_TEAM, PERSON } from "./helpers.ts";

const { registry } = loadRegistry(EXAMPLE);
const ADA = `user:${PERSON}`;
const BEN = "user:22222222-2222-2222-2222-222222222222";

interface As {
  principal: string;
  name: string;
  groups: string[];
}
const ada: As = { principal: ADA, name: "Ada Lab", groups: [LAB_TEAM, ENGINEERS] };
const ben: As = { principal: BEN, name: "Ben Lab", groups: [LAB_TEAM] };
const sponsor: As = { principal: `user:${LAB_SPONSOR}`, name: "Sam Sponsor", groups: [ENGINEERS] };

let store: ConversationStore;
let sand: FakeSand;
let api: (request: Request) => Promise<Response>;

/** The fake Sand is manual: the agent asks only when a test calls `sand.ask`, and a turn ends with `finishTurns`. */
beforeEach(async () => {
  store = (await testStores()).conversations;
  sand = new FakeSand({ manual: true });
  api = createApi({ registry: () => registry, authenticate: devAuthenticator(), conversations: { store, sand, environment: "dev" } });
});

async function call(method: string, path: string, as: As, body?: unknown) {
  const headers: Record<string, string> = {
    "x-agentplane-principal": as.principal,
    "x-agentplane-groups": as.groups.join(","),
    "x-agentplane-name": encodeURIComponent(as.name),
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await api(new Request(`http://local${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: response.status, body: (await response.json()) as any };
}

/** A chat of Ada with the lab agent; its turn runs. Returns the conversation ID and the Sand session ID. */
async function newChat(members: string[] = []) {
  const { status, body } = await call("POST", "/v1/chats", ada, { agentId: "lab", content: "Book the bench.", clientRequestId: "c1", members });
  expect(status).toBe(201);
  const sessionId = [...sand.sessions.keys()].at(-1)!;
  return { id: body.conversation.id as string, sessionId };
}

const CHOICE = { kind: "choice" as const, title: "Which bench?", options: ["north", "south"] };
const page = (id: string, as: As = ada) => call("GET", `/v1/conversations/${id}/messages?after=0&wait=0`, as);
const answer = (id: string, question: string, as: As, body: Record<string, unknown>) => call("POST", `/v1/conversations/${id}/questions/${encodeURIComponent(question)}`, as, body);

describe("questions of the agent in a chat (Sand E6, route parent)", () => {
  test("a chat and a thread make their Sand session with the route parent", async () => {
    const { sessionId } = await newChat();
    expect(sand.sessions.get(sessionId)!.questions).toEqual({ route: "parent" });
    await call("POST", "/v1/rooms/lab/threads", ada, { agentId: "lab", content: "@Lab hi", clientRequestId: "t1" });
    expect([...sand.sessions.values()].at(-1)!.questions).toEqual({ route: "parent" });
  });

  test("question opened: the messages show it and the turn waits for input; the list has it", async () => {
    const { id, sessionId } = await newChat();
    expect((await page(id)).body.questions).toEqual([]);
    const requestId = sand.ask(sessionId, CHOICE);
    const { body } = await page(id);
    expect(body.turn).toMatchObject({ phase: "input" });
    expect(body.turn.parked).toBeUndefined();
    expect(body.conversation.status).toBe("working");
    expect(body.questions).toEqual([
      expect.objectContaining({ id: requestId, kind: "choice", title: "Which bench?", options: ["north", "south"], allowOther: false, questions: [], form: null }),
    ]);
    const list = await call("GET", `/v1/conversations/${id}/questions`, ada);
    expect(list.status).toBe(200);
    expect(list.body.questions.map((question: any) => question.id)).toEqual([requestId]);
    // A reader who cannot write still sees the question (the sponsor reads every chat of the agent).
    expect((await call("GET", `/v1/conversations/${id}/questions`, sponsor)).body.questions).toHaveLength(1);
  });

  test("a long poll answers when the agent asks", async () => {
    const { id, sessionId } = await newChat();
    const first = await page(id);
    const poll = call("GET", `/v1/conversations/${id}/messages?after=${first.body.cursor}&wait=25`, ada);
    // Until the poll waits on the turn in the fake Sand: yield to the event loop.
    while (![...sand.sessions.values()].some((session) => session.listeners.size > 0)) await new Promise((resolve) => setImmediate(resolve));
    sand.ask(sessionId, CHOICE);
    const { body } = await poll;
    expect(body.turn.phase).toBe("input");
    expect(body.questions).toHaveLength(1);
  });

  test("answered: Sand gets the answer with the person as the actor; the turn goes on and ends", async () => {
    const { id, sessionId } = await newChat();
    const requestId = sand.ask(sessionId, CHOICE);
    const { status, body } = await answer(id, requestId, ada, { values: [["south"]], clientRequestId: "a1" });
    expect(status).toBe(200);
    expect(body).toEqual({ answered: requestId, delivered: true, parked: false });
    expect(sand.requestsOf(sessionId)[0]).toMatchObject({ status: "resolved", resolvedBy: ADA, resolution: { type: "answer", values: [["south"]] } });
    // A retry with the same clientRequestId gets the first result.
    expect((await answer(id, requestId, ada, { values: [["south"]], clientRequestId: "a1" })).body).toEqual(body);
    const after = await page(id);
    expect(after.body.questions).toEqual([]);
    expect(after.body.turn.phase).toBe("working");
    await finishTurns(sand);
    expect((await page(id)).body.turn.phase).toBe("idle");
  });

  test("a form: the answer by field name", async () => {
    const { id, sessionId } = await newChat();
    const requestId = sand.ask(sessionId, {
      kind: "question",
      title: "Booking",
      form: {
        fields: [
          { name: "bench", label: "Bench", kind: "choice", multi: false, required: true, options: [{ value: "n", label: "North" }], other: false, multiline: false, defaults: [] },
          { name: "note", label: "Note", kind: "text", multi: false, required: false, other: false, multiline: true, defaults: [] },
        ],
      },
    });
    const listed = (await page(id)).body.questions[0];
    expect(listed.form.fields.map((field: any) => field.name)).toEqual(["bench", "note"]);
    expect((await answer(id, requestId, ada, { fields: { bench: "North", note: "Morning." }, clientRequestId: "a1" })).status).toBe(200);
    expect(sand.requestsOf(sessionId)[0]!.resolution).toEqual({ type: "answer", values: [["n"], ["Morning."]], fields: { bench: "n", note: "Morning." } });
  });

  test("invalid answer: 400 invalid_answer with Sand's reason; the question stays open", async () => {
    const { id, sessionId } = await newChat();
    const requestId = sand.ask(sessionId, CHOICE);
    const wrong = await answer(id, requestId, ada, { values: [["east"]], clientRequestId: "a1" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toEqual({ code: "invalid_answer", message: '"east" is not an option for question 1. Change the answer and send it again.' });
    const none = await answer(id, requestId, ada, { clientRequestId: "a2" });
    expect(none.status).toBe(400);
    expect(none.body.error.code).toBe("invalid");
    expect((await page(id)).body.questions).toHaveLength(1);
    expect(sand.requestsOf(sessionId)[0]!.status).toBe("open");
  });

  test("canceled by the agent: the question goes away; an answer is 409 not_open", async () => {
    const { id, sessionId } = await newChat();
    const requestId = sand.ask(sessionId, CHOICE);
    sand.cancelRequest(sessionId, requestId);
    const { body } = await page(id);
    expect(body.questions).toEqual([]);
    expect(body.turn.phase).toBe("working");
    const late = await answer(id, requestId, ada, { values: [["north"]], clientRequestId: "a1" });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe("not_open");
  });

  test("Stop cancels the open question", async () => {
    const { id, sessionId } = await newChat();
    sand.ask(sessionId, CHOICE);
    expect((await call("POST", `/v1/conversations/${id}/interrupt`, ada, {})).status).toBe(200);
    const { body } = await page(id);
    expect(body.questions).toEqual([]);
    expect(body.turn.phase).toBe("stopped");
    expect(sand.requestsOf(sessionId)[0]!.status).toBe("canceled");
  });

  test("only a person who may write answers: not the sponsor (not a member), not an outsider", async () => {
    await call("GET", "/v1/me", ben);
    const { id, sessionId } = await newChat([BEN]);
    const requestId = sand.ask(sessionId, CHOICE);
    // The sponsor reads the chat and can invoke the agent, but is not a member.
    const bySponsor = await answer(id, requestId, { ...sponsor, groups: [ENGINEERS, LAB_TEAM] }, { values: [["north"]], clientRequestId: "s1" });
    expect(bySponsor.status).toBe(403);
    expect(bySponsor.body.error.code).toBe("not_member");
    expect((await answer(id, requestId, sponsor, { values: [["north"]], clientRequestId: "s2" })).body.error.code).toBe("not_in_invoke_list");
    const outsider: As = { principal: "user:33333333-3333-3333-3333-333333333333", name: "Olga", groups: [] };
    expect((await answer(id, requestId, outsider, { values: [["north"]], clientRequestId: "o1" })).status).toBe(404);
    expect(sand.requestsOf(sessionId)[0]!.status).toBe("open");
    // Another member of the chat may answer.
    expect((await answer(id, requestId, ben, { values: [["north"]], clientRequestId: "b1" })).status).toBe(200);
    expect(sand.requestsOf(sessionId)[0]!.resolvedBy).toBe(BEN);
  });

  test("a question while the member is away: Sand parks the session; a reload shows it; the answer starts it again", async () => {
    const { id, sessionId } = await newChat();
    const requestId = sand.ask(sessionId, CHOICE);
    sand.park(sessionId);
    // The member comes back: a new read from the start (as the web app after a reload).
    const { body } = await page(id);
    expect(body.turn).toMatchObject({ phase: "input", parked: true });
    expect(body.questions.map((question: any) => question.id)).toEqual([requestId]);
    expect(body.conversation.status).toBe("working");
    const answered = await answer(id, requestId, ada, { values: [["north"]], clientRequestId: "a1" });
    expect(answered.body).toEqual({ answered: requestId, delivered: false, parked: true });
    expect((await page(id)).body.turn.phase).toBe("working");
    await finishTurns(sand);
    expect((await page(id)).body.turn.phase).toBe("idle");
  });

  test("a thread: a person who can invoke the agent answers", async () => {
    const created = await call("POST", "/v1/rooms/lab/threads", ada, { agentId: "lab", content: "@Lab book the bench", clientRequestId: "t1" });
    const id = created.body.conversation.id;
    const sessionId = [...sand.sessions.keys()].at(-1)!;
    const requestId = sand.ask(sessionId, CHOICE);
    expect((await page(id, ben)).body.questions).toHaveLength(1);
    expect((await answer(id, requestId, ben, { values: [["north"]], clientRequestId: "b1" })).status).toBe(200);
    expect(sand.requestsOf(sessionId)[0]!.resolvedBy).toBe(BEN);
  });
});

describe("the fake Sand's check of an answer (as sand normalizeRequestAnswer)", () => {
  test("questions: one value list each; an option unless allowOther; a required value; one value unless multiSelect", () => {
    const request = {
      id: "r",
      kind: "question" as const,
      title: "t",
      questions: [
        { id: "a", text: "A?", options: ["x", "y"], multiSelect: false },
        { id: "b", text: "B?", options: ["p", "q"], multiSelect: true, optional: true },
      ],
    };
    expect(checkAnswer(request, { type: "answer", values: [["x"], ["p", "q"]] })).toEqual({ answer: { type: "answer", values: [["x"], ["p", "q"]] } });
    expect(checkAnswer(request, { type: "answer", values: [], fields: { a: "y" } })).toEqual({ answer: { type: "answer", values: [["y"], []], fields: { a: "y" } } });
    expect(checkAnswer(request, { type: "answer", values: [["x"]] })).toEqual({ reason: "expected one value list for each of the 2 questions" });
    expect(checkAnswer(request, { type: "answer", values: [[], []] })).toEqual({ reason: "question 1 needs an answer" });
    expect(checkAnswer(request, { type: "answer", values: [["x", "y"], []] })).toEqual({ reason: "question 1 accepts one value" });
    expect(checkAnswer(request, { type: "answer", values: [["z"], []] })).toEqual({ reason: '"z" is not an option for question 1' });
    expect(checkAnswer({ ...request, allowOther: true }, { type: "answer", values: [["z"], []] })).toMatchObject({ answer: { values: [["z"], []] } });
    expect(checkAnswer({ id: "p", kind: "permission", title: "t" }, { type: "answer", values: [] })).toEqual({ reason: '"permission" requests need allow_once, allow_session, or deny' });
  });

  test("a run's session has the route off: the agent has no ask tool", async () => {
    const off = new FakeSand({ manual: true });
    const ref = await off.createSession({ identity: "lab-dev", actor: ADA, title: "t", labels: {}, questions: { route: "off" }, clientRequestId: "ap-0123456789" });
    await off.sendPrompt({ identity: "lab-dev", sessionId: ref.sessionId, actor: ADA, content: "go", clientRequestId: "ap-aaaaaaaaaa" });
    expect(() => off.ask(ref.sessionId, CHOICE)).toThrow("no ask tool");
  });
});
