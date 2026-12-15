import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApi } from "../src/api.ts";
import { devAuthenticator } from "../src/auth.ts";
import { mentionsAgent, threadPrompt } from "../src/mention.ts";
import { THREAD_NOTE } from "../src/registry/instructions.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { FakeSand } from "../src/sand.ts";
import { ConversationStore } from "../src/store.ts";
import { testStores } from "./test-db.ts";
import { ENGINEERS, EXAMPLE, finishTurns, PERSON, LAB_TEAM } from "./helpers.ts";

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

let store: ConversationStore;
let sand: FakeSand;
let api: (request: Request) => Promise<Response>;
const files: string[] = [];

/** The fake Sand is manual: a turn runs until the test ends it with `settle`. */
async function setup(options: { path?: string; sand?: FakeSand } = {}) {
  store = options.path ? new ConversationStore(options.path) : (await testStores()).conversations;
  sand = options.sand ?? new FakeSand({ manual: true });
  api = createApi({ registry: () => registry, authenticate: devAuthenticator(), conversations: { store, sand, environment: "dev" } });
}

afterEach(async () => {
  await store?.close();
  // Windows can keep the file locked for a moment: a temporary file stays then.
  for (const file of files.splice(0)) {
    try {
      rmSync(file, { force: true });
    } catch {}
  }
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

async function newThread(content = "@Lab what is the status of sample 42?") {
  const { body } = await call("POST", "/v1/rooms/lab/threads", ada, { agentId: "lab", content, clientRequestId: "t1" });
  return body.conversation.id as string;
}

const say = (id: string, as: As, content: string, clientRequestId: string) => call("POST", `/v1/conversations/${id}/messages`, as, { content, clientRequestId });
const prompts = () => [...sand.sessions.values()].flatMap((session) => session.prompts);
const messages = async (id: string, after = 0) => (await call("GET", `/v1/conversations/${id}/messages?after=${after}`, ada)).body;
const settle = () => finishTurns(sand);

describe("mentions", () => {
  const agent = { id: "lab", displayName: "Lab" };
  const sandbox = { id: "sandbox-agent", displayName: "Sandbox Agent" };

  test("@id and @display name, in any case, anywhere in the text", () => {
    for (const text of ["@lab hi", "hi @Lab", "@LAB", "(@lab)", "thanks,@lab?", "ask @lab.", "@lab: what now", "line one\n@Lab line two"]) {
      expect(mentionsAgent(text, agent)).toBe(true);
    }
    for (const text of ["@sandbox-agent hi", "@Sandbox Agent hi", "@sandbox agent, look", "hey @SANDBOX   AGENT"]) {
      expect(mentionsAgent(text, sandbox)).toBe(true);
    }
  });

  test("not a mention: an e-mail address, a longer name, a domain, no @", () => {
    for (const text of ["mail a@lab.example.com", "ada@lab", "@labteam", "@lab-notes", "@lab.example", "@lab_x", "lab please", "Great thank you", "@@lab"]) {
      expect(mentionsAgent(text, agent)).toBe(false);
    }
    expect(mentionsAgent("@Sandbox is down", sandbox)).toBe(false);
    expect(mentionsAgent("@sandbox-agents", sandbox)).toBe(false);
  });

  test("the prompt frames the earlier messages, then the question", () => {
    const prompt = threadPrompt({ name: "Ada", at: "2026-12-05 10:02 UTC", text: "@Lab sum it up" }, [
      { name: "Ben", at: "2026-12-05 10:00 UTC", text: "sample 42 is late" },
      { name: "Olga", at: "2026-12-05 10:01 UTC", text: "and 43" },
    ]);
    expect(prompt).toContain("Messages in the thread since your last reply");
    expect(prompt.indexOf("Ben:\nsample 42 is late")).toBeLessThan(prompt.indexOf("Olga:\nand 43"));
    expect(prompt).toEndWith("Now Ada mentions you and asks (2026-12-05 10:02 UTC):\n\n@Lab sum it up");
    expect(threadPrompt({ name: "Ada", at: "t", text: "hi" }, [])).toBe("Ada asks you (t):\n\nhi");
  });
});

describe("threads: the agent answers when mentioned", () => {
  test("the first message of a thread goes to the agent; the session has the thread note", async () => {
    await setup();
    const id = await newThread();
    expect(prompts()).toHaveLength(1);
    expect(prompts()[0]!.content).toBe(`Ada Lab asks you (${prompts()[0]!.createdAt.slice(0, 16).replace("T", " ")} UTC):\n\n@Lab what is the status of sample 42?`);
    const session = [...sand.sessions.values()][0]!;
    expect(session.instructions).toContain(THREAD_NOTE);
    await settle();
    const page = await messages(id);
    // The person's message is the stored text, not the prompt; one message by the person, one by the agent.
    expect(page.messages.map((m: any) => [m.author.kind, m.author.kind === "person" ? m.text : "answer"])).toEqual([
      ["person", "@Lab what is the status of sample 42?"],
      ["agent", "answer"],
    ]);
    expect(page.messages[0].id).toBe(`u_${prompts()[0]!.id}`);
    expect(page.messages[0].turn).toBe(prompts()[0]!.id);
  });

  test("a message with no mention: no prompt, stored, listed in order, no turn", async () => {
    await setup();
    const id = await newThread();
    await settle();
    const sent = await say(id, ben, "Great thank you", "b1");
    expect(sent.status).toBe(201);
    expect(sent.body.message).toMatchObject({ text: "Great thank you", author: { kind: "person", principal: BEN, name: "Ben Lab" } });
    expect(sent.body.message.status).toBeUndefined();
    expect(sent.body.message.turn).toBeUndefined();
    expect(prompts()).toHaveLength(1);

    const page = await messages(id);
    expect(page.messages.map((m: any) => m.author.kind === "agent" ? "agent" : m.text)).toEqual(["@Lab what is the status of sample 42?", "agent", "Great thank you"]);
    expect(page.conversation.status).toBe("idle");
    expect(page.conversation.actors.map((a: any) => a.principal)).toEqual([ADA, BEN]);

    // A retry gives the first message.
    const again = await say(id, ben, "Great thank you", "b1");
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ created: false, message: { id: sent.body.message.id } });

    // A poll after the cursor gets only what is new; the cursor can be between two transcript seqs.
    const cursor = page.cursor;
    expect(cursor).toBe(sent.body.message.seq);
    expect((await messages(id, cursor)).messages).toEqual([]);
    const next = await say(id, ada, "ok", "a2");
    expect((await messages(id, cursor)).messages.map((m: any) => m.id)).toEqual([next.body.message.id]);
  });

  test("a mention sends the messages since the last prompt, in order, then the question", async () => {
    await setup();
    const id = await newThread();
    await settle();
    await say(id, ben, "sample 42 is late again", "b1");
    await say(id, ada, "the analyzer is free on Friday", "a1");
    const asked = await say(id, ben, "@lab can you check the batch?", "b2");
    expect(asked.body.message).toMatchObject({ status: "working", text: "@lab can you check the batch?" });
    expect(prompts()).toHaveLength(2);
    const second = prompts()[1]!;
    expect(second.author).toBe(BEN);
    expect(second.content).toContain("Messages in the thread since your last reply");
    const late = second.content.indexOf("Ben Lab:\nsample 42 is late again");
    const friday = second.content.indexOf("Ada Lab:\nthe analyzer is free on Friday");
    const question = second.content.indexOf("Now Ben Lab mentions you and asks");
    expect(late).toBeGreaterThan(0);
    expect(friday).toBeGreaterThan(late);
    expect(question).toBeGreaterThan(friday);
    expect(second.content).toEndWith("@lab can you check the batch?");
    expect(second.content).not.toContain("what is the status of sample 42");
    // A retry of the mention gives the stored message, and Sand gets no second prompt.
    const retried = await say(id, ben, "@lab can you check the batch?", "b2");
    expect(retried.body).toMatchObject({ created: false, message: { id: asked.body.message.id, seq: asked.body.message.seq } });
    expect(prompts()).toHaveLength(2);
    await settle();

    // The next mention carries only the messages after this prompt.
    await say(id, ada, "thanks", "a2");
    await say(id, ben, "@Lab and sample 43?", "b3");
    const third = prompts()[2]!;
    expect(third.content).toContain("Ada Lab:\nthanks");
    expect(third.content).not.toContain("sample 42 is late again");
    expect(third.content).not.toContain("check the batch");
    await settle();

    // A mention with nothing before it: the question with the name.
    await say(id, ada, "@lab one more", "a3");
    expect(prompts()[3]!.content).toStartWith("Ada Lab asks you (");

    await settle();
    const page = await messages(id);
    const people = page.messages.filter((m: any) => m.author.kind === "person").map((m: any) => m.text);
    expect(people).toEqual([
      "@Lab what is the status of sample 42?",
      "sample 42 is late again",
      "the analyzer is free on Friday",
      "@lab can you check the batch?",
      "thanks",
      "@Lab and sample 43?",
      "@lab one more",
    ]);
    expect(page.messages.filter((m: any) => m.author.kind === "agent")).toHaveLength(4);
    // The stored messages come in seq order, and the agent's answer of each turn after its question.
    const seqs = page.messages.map((m: any) => m.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    const kinds = page.messages.map((m: any) => (m.author.kind === "agent" ? "A" : m.status ? "Q" : "-")).join("");
    expect(kinds).toBe("QA--QA-QAQA");
  });

  test("while a turn runs: a message with no mention is only stored; a mention queues a second prompt", async () => {
    await setup();
    const id = await newThread();
    expect((await messages(id)).conversation.status).toBe("working");
    await say(id, ben, "meanwhile: 42 arrived", "b1");
    expect(prompts()).toHaveLength(1);
    await say(id, ada, "@lab also 43?", "a1");
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]!.status).toBe("queued");
    expect(prompts()[1]!.content).toContain("Ben Lab:\nmeanwhile: 42 arrived");
    // The queued prompt is the stored message, after the message before it.
    const page = await messages(id);
    expect(page.messages.filter((m: any) => m.author.kind === "person").map((m: any) => [m.text, m.status ?? null])).toEqual([
      ["@Lab what is the status of sample 42?", "working"],
      ["meanwhile: 42 arrived", null],
      ["@lab also 43?", "working"],
    ]);
  });

  test("a chat is unchanged: every message goes to the agent", async () => {
    await setup();
    const { body } = await call("POST", "/v1/chats", ada, { agentId: "lab", content: "hello", clientRequestId: "c1" });
    await settle();
    await say(body.conversation.id, ada, "Great thank you", "a1");
    expect(prompts().map((prompt) => prompt.content)).toEqual(["hello", "Great thank you"]);
    const session = [...sand.sessions.values()][0]!;
    expect(session.instructions).not.toContain(THREAD_NOTE);
  });

  test("the stored messages survive a restart, and go with the next mention", async () => {
    const path = join(tmpdir(), `agentplane-threads-${crypto.randomUUID()}.db`);
    files.push(path, `${path}-journal`);
    await setup({ path });
    const keep = sand;
    const id = await newThread();
    await settle();
    await say(id, ben, "before the restart", "b1");
    await store.close();

    await setup({ path, sand: keep });
    const page = await messages(id);
    expect(page.messages.filter((m: any) => m.author.kind === "person").map((m: any) => m.text)).toEqual(["@Lab what is the status of sample 42?", "before the restart"]);
    await say(id, ada, "@lab after the restart", "a1");
    expect(prompts()[1]!.content).toContain("Ben Lab:\nbefore the restart");
  });

  test("Sand refuses a mention: the message is not kept and its context waits for the next mention", async () => {
    await setup();
    const id = await newThread();
    await settle();
    await say(id, ben, "context", "b1");
    const original = sand.sendPrompt.bind(sand);
    sand.sendPrompt = async () => {
      throw new (await import("../src/sand.ts")).SandError(503, "down");
    };
    expect((await say(id, ada, "@lab now", "a1")).status).toBe(502);
    sand.sendPrompt = original;
    expect((await messages(id)).messages.map((m: any) => m.text)).not.toContain("@lab now");
    const retry = await say(id, ada, "@lab now", "a1");
    expect(retry.status).toBe(201);
    expect(prompts()[1]!.content).toContain("Ben Lab:\ncontext");
  });
});
