// An in-memory implementation of docs/api.md, with dev sign-in, for the web app before (or without) the real server.
//
//   bun run mock                 listens on http://127.0.0.1:8080 (PORT changes it)
//
// It reads the agents from ../examples/registry (MOCK_REGISTRY changes it) and the people from
// scripts/dev-people.json (AGENTPLANE_DEV_PEOPLE changes it). An agent answers about 1.5 s after each message. A
// message with the word "fail" makes the turn fail. When web/dist exists, the mock also serves the built app.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { exampleValue, validateJson, type JsonSchema } from "../../src/runs/json-schema.ts";

type Principal = string;
interface Person { principal: Principal; name: string | null }
interface DevPerson { principal: Principal; name: string; groups: string[]; roles: string[] }
interface Agent {
  id: string;
  displayName: string;
  description: string;
  team: string;
  sponsors: string[];
  invoke: { groups: string[]; users: string[] };
  visibility: "team" | "private";
  personas: { id: string; description: string }[];
  /** The definition as written, for `GET /v1/agents/{id}`. */
  raw: Record<string, any>;
}
interface Message {
  id: string;
  seq: number;
  at: string;
  author: { kind: "person"; principal: Principal; name: string | null } | { kind: "agent"; agentId: string; displayName: string };
  text: string;
  status?: "sending" | "working" | "done" | "failed" | "stopped";
  turn?: string;
}
/** The agent's work (docs/api.md, `Activity`). */
interface Activity {
  id: string;
  seq: number;
  turn: string | null;
  kind: "tool" | "subagent" | "job" | "notice" | "other";
  name: string;
  title: string | null;
  status: "running" | "ok" | "error" | "canceled";
  parent: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  input: string | null;
  output: string | null;
  error: string | null;
}
interface Conversation {
  id: string;
  kind: "chat" | "thread";
  agentId: string;
  team: string;
  persona: string | null;
  visibility: "private" | "team";
  title: string;
  createdBy: Person;
  createdAt: string;
  lastActivityAt: string;
  members: Person[];
  actors: Person[];
  status: "idle" | "working" | "failed";
}
interface Stored {
  conversation: Conversation;
  messages: Message[];
  activity: Activity[];
  /** The last seq of messages and activity. */
  seq: number;
  /** The state of the agent's turn (docs/api.md, `Turn`). */
  turn: { phase: "idle" | "starting" | "working" | "failed" | "stopped"; promptId: string | null; error: string | null; stoppedBy: Principal | null };
  /** Stops the running turn. */
  stop?: (by: Principal) => void;
  waiters: Set<() => void>;
  inputs: Map<string, Message>; // principal + clientRequestId -> the first message
}
interface Caller { principal: Principal; name: string | null; userId: string | null; groups: string[]; roles: string[] }

const WEB = resolve(import.meta.dir, "..");
const REGISTRY = resolve(process.env.MOCK_REGISTRY ?? join(WEB, "..", "examples", "registry"));
const PEOPLE_FILE = resolve(process.env.AGENTPLANE_DEV_PEOPLE ?? join(import.meta.dir, "dev-people.json"));
const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? "127.0.0.1";
const REPLY_MS = Number(process.env.MOCK_REPLY_MS ?? 1500);
const AUDITOR = "agentplane.auditor";

// ---- The registry and the people ----

function loadAgents(): Map<string, Agent> {
  const dir = join(REGISTRY, "agents");
  const agents = new Map<string, Agent>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort()) {
    const raw = Bun.YAML.parse(readFileSync(join(dir, file), "utf8")) as Record<string, any>;
    agents.set(raw.id, {
      id: raw.id,
      displayName: raw.displayName,
      description: raw.description,
      team: raw.team,
      sponsors: (raw.sponsors ?? []).map((s: string) => s.toLowerCase()),
      invoke: { groups: (raw.invoke?.groups ?? []).map((g: string) => g.toLowerCase()), users: (raw.invoke?.users ?? []).map((u: string) => u.toLowerCase()) },
      visibility: raw.visibility ?? "team",
      personas: (raw.personas ?? []).map((p: any) => ({ id: p.id, description: p.description })),
      raw,
    });
  }
  return agents;
}

const agents = loadAgents();
const devPeople = JSON.parse(readFileSync(PEOPLE_FILE, "utf8")) as DevPerson[];
// The people who "signed in before": all dev people, thus the member picker has names from the start.
const people = new Map<Principal, Person>(devPeople.map((p) => [p.principal, { principal: p.principal, name: p.name }]));
const dev = (i: number): DevPerson => devPeople[i]!;

// ---- Access (the rules of docs/api.md and src/access.ts, simplified) ----

function canInvoke(agent: Agent, caller: Caller): { allow: true } | { allow: false; reason: string; message: string } {
  if (caller.userId && agent.invoke.users.includes(caller.userId)) return { allow: true };
  if (agent.invoke.groups.some((g) => caller.groups.includes(g))) return { allow: true };
  return { allow: false, reason: "not_in_invoke_list", message: `You are not in the invoke list of "${agent.id}". Ask a sponsor of the agent for access.` };
}
const isSponsor = (agent: Agent, caller: Caller) => caller.userId !== null && agent.sponsors.includes(caller.userId);
const isAuditor = (caller: Caller) => caller.roles.includes(AUDITOR);

function canRead(s: Stored, caller: Caller): boolean {
  const agent = agents.get(s.conversation.agentId)!;
  if (isSponsor(agent, caller) || isAuditor(caller)) return true;
  if (s.conversation.kind === "chat") return s.conversation.members.some((m) => m.principal === caller.principal);
  return s.conversation.actors.some((a) => a.principal === caller.principal) || canInvoke(agent, caller).allow;
}
function canWrite(s: Stored, caller: Caller): boolean {
  const agent = agents.get(s.conversation.agentId)!;
  if (!canInvoke(agent, caller).allow) return false;
  if (s.conversation.kind === "chat") return s.conversation.members.some((m) => m.principal === caller.principal);
  return true;
}

// ---- The store ----

const store = new Map<string, Stored>();
const created = new Map<string, string>(); // principal + clientRequestId -> conversation id

const rid = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
const person = (c: Caller | DevPerson): Person => ({ principal: c.principal, name: c.name ?? people.get(c.principal)?.name ?? null });

function notify(s: Stored) {
  for (const w of s.waiters) w();
  s.waiters.clear();
}

function addActor(s: Stored, p: Person) {
  if (!s.conversation.actors.some((a) => a.principal === p.principal)) s.conversation.actors.push(p);
}

function append(s: Stored, author: Message["author"], text: string, at = new Date(), status?: Message["status"]): Message {
  const id = rid("msg");
  const turn = author.kind === "person" ? id : [...s.messages].reverse().find((m) => m.author.kind === "person")?.turn;
  const message: Message = { id, seq: ++s.seq, at: at.toISOString(), author, text, ...(status ? { status } : {}), ...(turn ? { turn } : {}) };
  s.messages.push(message);
  s.conversation.lastActivityAt = message.at;
  notify(s);
  return message;
}

/** A tool call (or other work) of the turn of `message`; called again with the same ID, it changes the entry. */
function work(s: Stored, message: Message, entry: Partial<Activity> & { id: string; name: string }, at = new Date()) {
  const before = s.activity.find((a) => a.id === entry.id);
  const startedAt = before?.startedAt ?? entry.startedAt ?? at.toISOString();
  const status = entry.status ?? "ok";
  const endedAt = status === "running" ? null : (before?.endedAt ?? entry.endedAt ?? at.toISOString());
  const next: Activity = {
    kind: "tool", title: null, parent: null, input: null, output: null, error: null,
    ...before, ...entry,
    seq: ++s.seq, turn: message.turn ?? null, status, startedAt, endedAt,
    durationMs: endedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : null,
  };
  s.activity = [...s.activity.filter((a) => a.id !== entry.id), next];
  notify(s);
}

function agentAuthor(agent: Agent): Message["author"] {
  return { kind: "agent", agentId: agent.id, displayName: agent.displayName };
}

/** A person's message: the agent works for REPLY_MS, then answers. */
function personSays(s: Stored, who: Person, text: string): Message {
  addActor(s, who);
  const message = append(s, { kind: "person", principal: who.principal, name: who.name }, text, new Date(), "working");
  s.conversation.status = "working";
  // The first quarter of the turn: the sandbox starts.
  s.turn = { phase: "starting", promptId: message.id, error: null, stoppedBy: null };
  notify(s);
  const agent = agents.get(s.conversation.agentId)!;
  const search = { id: rid("tc"), name: "github__search_code", input: JSON.stringify({ query: text.slice(0, 60) }, null, 2) };
  const timers: ReturnType<typeof setTimeout>[] = [];
  const later = (ms: number, f: () => void) => timers.push(setTimeout(f, ms));
  s.stop = (by) => {
    for (const t of timers) clearTimeout(t);
    s.stop = undefined;
    for (const a of s.activity) if (a.turn === message.turn && a.status === "running") work(s, message, { ...a, status: "canceled" });
    message.status = "stopped";
    s.conversation.status = "idle";
    s.turn = { phase: "stopped", promptId: message.id, error: null, stoppedBy: by };
    notify(s);
  };
  later(REPLY_MS / 4, () => {
    s.turn = { ...s.turn, phase: "working" };
    work(s, message, { ...search, status: "running" });
  });
  if (/github/i.test(text)) {
    later(REPLY_MS / 3, () => work(s, message, { id: rid("tc"), name: "github__get_me", input: "{}", status: "error", error: "no tool github__get_me" }));
  }
  later((REPLY_MS * 2) / 3, () => work(s, message, { ...search, status: "ok", output: "3 results:\nsrc/scheduler/throughput.ts\nsrc/scheduler/api.ts\ndocs/throughput.md" }));
  later(REPLY_MS, () => {
    s.stop = undefined;
    if (/\bfail\b/i.test(text)) {
      s.turn = { phase: "failed", promptId: message.id, error: "The model provider answered 529: overloaded. Try again later.", stoppedBy: null };
      message.status = "failed";
      s.conversation.status = "failed";
      s.conversation.lastActivityAt = new Date().toISOString();
      notify(s);
      return;
    }
    message.status = "done";
    s.conversation.status = "idle";
    s.turn = { phase: "idle", promptId: message.id, error: null, stoppedBy: null };
    append(s, agentAuthor(agent), fakeAnswer(agent, who, text, s.conversation));
  });
  return message;
}

function fakeAnswer(agent: Agent, who: Person, text: string, c: Conversation): string {
  const first = (who.name ?? "there").split(" ")[0];
  const topic = text.length > 80 ? `${text.slice(0, 77)}…` : text;
  const others = c.members.filter((m) => m.principal !== who.principal).map((m) => m.name?.split(" ")[0]).filter(Boolean);
  const lines = [
    `Thanks, ${first}. Here is what I found about **${topic.replace(/[*_`]/g, "")}**:`,
    "",
    `1. I checked the ${agent.displayName.toLowerCase()} services and their recent changes.`,
    "2. Nothing is blocked. The numbers below are from the last 24 hours.",
    "",
    "| Check | Result |",
    "| --- | --- |",
    "| Health | `ok` |",
    `| Open incidents | ${(text.length % 3) + 0} |`,
    "",
  ];
  if (others.length) lines.push(`${others.join(" and ")}, I can explain more if you have questions.`);
  else lines.push("Ask me a follow-up question when you need more detail.");
  return lines.join("\n");
}

function newConversation(kind: "chat" | "thread", agent: Agent, by: Person, at: Date, opts: { title?: string; persona?: string | null; members?: Person[] }): Stored {
  const conversation: Conversation = {
    id: rid("cnv"),
    kind,
    agentId: agent.id,
    team: agent.team,
    persona: opts.persona ?? null,
    visibility: kind === "chat" ? "private" : "team",
    title: opts.title ?? (kind === "chat" ? `Chat with ${agent.displayName}` : `Thread with ${agent.displayName}`),
    createdBy: by,
    createdAt: at.toISOString(),
    lastActivityAt: at.toISOString(),
    members: kind === "chat" ? [by, ...(opts.members ?? []).filter((m) => m.principal !== by.principal)] : [],
    actors: [],
    status: "idle",
  };
  const s: Stored = { conversation, messages: [], activity: [], seq: 0, turn: { phase: "idle", promptId: null, error: null, stoppedBy: null }, waiters: new Set(), inputs: new Map() };
  store.set(conversation.id, s);
  return s;
}

// ---- Seed data: a few chats and threads, so that the app is not empty ----

function seed() {
  const ago = (min: number) => new Date(Date.now() - min * 60_000);
  const [ada, ben, chloe, dan] = [person(dev(0)), person(dev(1)), person(dev(2)), person(dev(3))];
  const lab = agents.get("lab"), platform = agents.get("platform"), payments = agents.get("payments");
  const say = (s: Stored, who: Person | Agent, text: string, at: Date): Message | undefined => {
    if ("principal" in who) {
      addActor(s, who);
      return append(s, { kind: "person", principal: who.principal, name: who.name }, text, at, "done");
    }
    append(s, agentAuthor(who), text, at);
  };
  if (lab) {
    const c = newConversation("chat", lab, ada, ago(130), { title: "Assay throughput for Q1", members: [ben] });
    say(c, ada, "What is the planned assay throughput for the north lab in Q1?", ago(130));
    say(c, lab, "The Q1 plan for the **north lab** is in the scheduler. In short:\n\n| Month | Samples | Change |\n| --- | --- | --- |\n| January | 18,400 | +4% |\n| February | 17,950 | -2% |\n| March | 21,300 | +19% |\n\nThe March peak comes from the spring study. The scheduler API (`GET /throughput/north?quarter=Q1`) has the details.", ago(129));
    const asked = say(c, ben, "Can we cover the March peak with the current instrument bookings?", ago(42));
    if (asked) {
      const t = (ms: number) => new Date(ago(42).getTime() + ms).toISOString();
      work(c, asked, { id: rid("tc"), name: "read", input: "bookings/instruments-2026.md", startedAt: t(0), endedAt: t(400) });
      work(c, asked, { id: rid("tc"), name: "bash", input: "python throughput.py --lab north --month 2026-03\n(in /workspace/scheduler)", output: "21300 samples\ncapacity 19500\ngap 1800", startedAt: t(500), endedAt: t(3700) });
      work(c, asked, { id: rid("tc"), name: "github__get_me", input: "{}", status: "error", error: "no tool github__get_me", startedAt: t(3800), endedAt: t(3890) });
    }
    say(c, lab, "Mostly. The current bookings cover **about 19,500 samples** a month. For March:\n\n- 1,800 samples need extra capacity.\n- The cheapest option is an evening shift on the second analyzer.\n\nI can draft a booking request if you want.", ago(41));
    const c2 = newConversation("thread", lab, ben, ago(300), { title: "Scheduler API returns 502 for large batches" });
    say(c2, ben, "Since this morning the scheduler API returns 502 for batches with more than 500 samples. Is this known?", ago(300));
    say(c2, lab, "Yes. The gateway timeout is 30 s, and large batches take longer since release 2.4.1. A fix is in review:\n\n```text\nscheduler#1482  Stream the sample validation\n```\n\nUntil then, split the batch into parts of 400 samples.", ago(299));
    say(c2, ada, "The fix is merged. It goes out with the next deployment at 14:00.", ago(95));
    const c3 = newConversation("thread", lab, ada, ago(60 * 26), { title: "Release notes for scheduler v2.4" });
    say(c3, ada, "Write the release notes for scheduler v2.4 from the merged pull requests.", ago(60 * 26));
    say(c3, lab, "## Scheduler v2.4\n\n- **New:** throughput by lab and by month.\n- **Changed:** the batch API validates samples in parallel.\n- **Fixed:** the export of empty weeks.\n\nI left out 3 internal changes.", ago(60 * 26 - 1));
  }
  if (platform) {
    const c = newConversation("chat", platform, ada, ago(60 * 20), { title: "Sandbox pool sizing" });
    say(c, ada, "How many sandboxes can the cloud-shared pool run at the same time?", ago(60 * 20));
    say(c, platform, "The `cloud-shared` pool runs **up to 40 sandboxes** at the same time. At 80% use, it adds nodes; that takes about 4 minutes.", ago(60 * 20 - 1));
    // A long answer with wide code blocks: the code scrolls inside its block, the page does not scroll.
    const feed = "https://pkgs.dev.azure.com/contoso/28b4f669-1d2e-4c55-9a7b-3f0e8d6c2a41/_packaging/internal-feed/nuget/v3/flat2/contoso.scheduler.client";
    const log = (n: number) => Array.from({ length: n }, (_, i) => `info :   GET ${feed}/index.json  (attempt ${i + 1}, OK ${120 + i}ms, cache miss, package source mapping: internal-feed)`).join("\n");
    const d = newConversation("chat", platform, ada, ago(30), { title: "Add the client package from the feed" });
    say(d, ada, "Can the sandbox read the internal feed?", ago(40));
    say(d, platform, `Yes, with the feed credential of the profile. The check:\n\n\`\`\`text\n${log(12)}\n\`\`\``, ago(39));
    say(d, ada, "Which version of Contoso.Scheduler.Client is in the internal feed?", ago(35));
    say(d, platform, `The feed has 4.2.0 (the latest) and 4.1.3. The search:\n\n\`\`\`text\n${log(20)}\n\`\`\``, ago(34));
    say(d, ada, "Add Contoso.Scheduler.Client from the internal feed to the API project.", ago(30));
    say(d, platform, `I added the package. The restore log:\n\n\`\`\`text\ndotnet add package Contoso.Scheduler.Client --source internal-feed\n${log(24)}\n\`\`\`\n\nThe second restore used the cache:\n\n\`\`\`text\n${log(16)}\ninfo : PackageReference for 'Contoso.Scheduler.Client' version '4.2.0' added to file '/workspace/api/src/Api/Api.csproj'.\n\`\`\`\n\nThe build passes.`, ago(29));
    const t = newConversation("thread", platform, dan, ago(200), { title: "How do I get a GPU sandbox?" });
    say(t, dan, "How do I get a sandbox with a GPU for a model test?", ago(200));
    say(t, platform, "GPU sandboxes are not in the shared pools yet. Use the `gpu-preview` pool: ask in this room, and a sponsor adds you.", ago(199));
  }
  if (payments) {
    const c = newConversation("chat", payments, ben, ago(75), { title: "Refund ledger mismatch", members: [chloe] });
    say(c, ben, "The refund ledger and the bank file differ by 3 entries for yesterday. Can you find them?", ago(75));
    say(c, payments, "I found the 3 entries. They are refunds that the bank booked after the cut-off at 23:00:\n\n- `RF-20931`\n- `RF-20944`\n- `RF-20945`\n\nThey are in today's file. No action is necessary.", ago(74));
    const t = newConversation("thread", payments, chloe, ago(60 * 5), { title: "Settlement batch timing" });
    say(t, chloe, "When does the settlement batch run on a bank holiday?", ago(60 * 5));
    say(t, payments, "On a bank holiday the batch runs on the next business day at **06:00**.", ago(60 * 5 - 1));
  }
}
seed();

// ---- HTTP ----

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const fail = (status: number, code: string, message: string) => json({ error: { code, message } }, status);

function callerOf(request: Request): Caller {
  const principal = request.headers.get("x-agentplane-principal")?.trim().toLowerCase();
  if (!principal) throw new HttpError(401, "unauthenticated", "dev auth: the header x-agentplane-principal is missing");
  const list = (h: string) => (request.headers.get(h) ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  let name = request.headers.get("x-agentplane-name");
  if (name) try { name = decodeURIComponent(name); } catch { /* keep it */ }
  const caller = { principal, name: name || null, userId: principal.startsWith("user:") ? principal.slice(5) : null, groups: list("x-agentplane-groups"), roles: list("x-agentplane-roles") };
  // A person who calls the API "signed in before" and is in the people list.
  if (principal.startsWith("user:")) people.set(principal, { principal, name: caller.name ?? people.get(principal)?.name ?? null });
  return caller;
}

async function body(request: Request): Promise<Record<string, any>> {
  try {
    const data = await request.json();
    if (data && typeof data === "object") return data as Record<string, any>;
  } catch { /* fall through */ }
  throw new HttpError(400, "invalid", "the body must be a JSON object");
}

function need(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, "invalid", `${name}: required`);
  return value;
}

function readable(id: string, caller: Caller): Stored {
  const s = store.get(id);
  if (!s || !canRead(s, caller)) throw new HttpError(404, "not_found", "no such conversation");
  return s;
}

const publicView = (a: Agent) => ({
  id: a.id, displayName: a.displayName, description: a.description, team: a.team, visibility: a.visibility,
  personas: [...a.personas, ...runPersonas(a).map((x, i) => ({ id: x.id, description: x.description, kind: "run", ...(i === 0 ? { default: true } : {}) }))],
});

// ---- Runs (docs/runs.md), simplified: a run ends after MOCK_REPLY_MS with an output from the output schema; an input
// with the word "fail" makes it fail. MOCK_SAND_WEB_URL gives the link to the "Sand session".

interface RunPersona { id: string; description: string; input: JsonSchema | null; output: JsonSchema | null; limits: { timeoutSeconds: number; maxTurns?: number } }
function runPersonas(agent: Agent): RunPersona[] {
  const schema = (file?: string) => (file ? (JSON.parse(readFileSync(join(REGISTRY, "agents", agent.id, file), "utf8")) as JsonSchema) : null);
  return (agent.raw.runPersonas ?? []).map((x: any) => ({ id: x.id, description: x.description, input: schema(x.input), output: schema(x.output), limits: x.limits ?? { timeoutSeconds: 1800 } }));
}
interface MockRun { view: Record<string, any>; caller: Principal; waiters: Set<() => void> }
const runs = new Map<string, MockRun>();
const runKeys = new Map<string, string>(); // caller + Idempotency-Key -> run ID
const problem = (status: number, code: string, detail: string, errors?: string[]) =>
  new Response(JSON.stringify({ type: `https://agentplane.dev/problems/${code}`, title: detail, status, detail, code, ...(errors ? { errors } : {}) }), { status, headers: { "content-type": "application/problem+json" } });

async function runRoute(request: Request, caller: Caller, p: string[], url: URL): Promise<Response> {
  const m = request.method;
  if (p.length === 2 && m === "POST") {
    const key = request.headers.get("idempotency-key");
    if (!key) return problem(400, "invalid_request", "the header Idempotency-Key is required (1-255 visible ASCII characters)");
    const known = runKeys.get(`${caller.principal}\n${key}`);
    if (known) return json(runs.get(known)!.view, 200);
    const input = await body(request);
    const agent = agents.get(String(input.agent));
    const personas = agent ? runPersonas(agent) : [];
    if (!agent || personas.length === 0) return problem(400, "unknown_agent", `there is no agent "${input.agent}" with run personas`);
    const decision = canInvoke(agent, caller);
    if (!decision.allow) return problem(403, "forbidden", decision.message);
    const persona = input.persona ? personas.find((x) => x.id === input.persona) : personas[0];
    if (!persona) return problem(400, "invalid_request", `the agent "${agent.id}" has no run persona "${input.persona}"`);
    const problems = persona.input ? validateJson(persona.input, input.input) : [];
    if (input.input === undefined || problems.length) return problem(400, "invalid_input", "the input does not match the input schema of the persona", problems.length ? problems : ["(input): required"]);
    if (input.identity?.mode === "on-behalf-of" && !agent.raw.runPersonas.find((x: any) => x.id === persona.id)?.repositories) {
      return problem(400, "invalid_request", `the run persona "${persona.id}" has no repository list: a run for a person needs "repositories" in the registry`);
    }
    const id = `run_mock${runs.size + 1}`;
    const now = new Date();
    const session = `ses-mock-${runs.size + 1}`;
    const web = process.env.MOCK_SAND_WEB_URL;
    const run: MockRun = {
      caller: caller.principal,
      waiters: new Set(),
      view: {
        id, agent: agent.id, persona: persona.id, status: "running",
        identity: input.identity?.mode === "on-behalf-of" ? { mode: "on-behalf-of", subject: String(input.identity.subject) } : { mode: "service" },
        metadata: input.metadata ?? {}, input: input.input, limits: persona.limits,
        createdAt: now.toISOString(), startedAt: now.toISOString(), finishedAt: null,
        deadlineAt: new Date(now.getTime() + persona.limits.timeoutSeconds * 1000).toISOString(), updatedAt: now.toISOString(),
        expiresAt: null, resumes: 0, session: { id: session, url: web ? `${web.replace(/\/+$/, "")}/s/${session}` : null },
        outputs: {}, missing: Object.keys((persona.output?.properties as object) ?? {}), invalid: [], result: null, error: null,
      },
    };
    runs.set(id, run);
    runKeys.set(`${caller.principal}\n${key}`, id);
    const fails = JSON.stringify(input.input).includes("fail");
    setTimeout(() => {
      if (run.view.status !== "running") return;
      const end = new Date().toISOString();
      const output = persona.output ? exampleValue(persona.output) : {};
      Object.assign(run.view, fails
        ? { status: "failed", finishedAt: end, updatedAt: end, error: { code: "internal", message: "the mock run failed (the input has the word \"fail\")", retryable: true } }
        : { status: "succeeded", finishedAt: end, updatedAt: end, outputs: output, missing: [], result: { output, artifacts: [] } });
      for (const wake of [...run.waiters]) wake();
    }, REPLY_MS);
    return json(run.view, 202);
  }
  const run = runs.get(p[2] ?? "");
  if (!run || run.caller !== caller.principal) return problem(404, "not_found", `there is no run "${p[2]}"`);
  if (p.length === 3 && m === "GET") {
    const wait = Math.max(0, Math.min(25, Number(url.searchParams.get("wait") ?? 0) || 0));
    if (wait > 0 && run.view.status === "running") {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); run.waiters.delete(done); resolve(); };
        const timer = setTimeout(done, wait * 1000);
        run.waiters.add(done);
        request.signal.addEventListener("abort", done, { once: true });
      });
    }
    return json(run.view);
  }
  if (p.length === 4 && p[3] === "cancel" && m === "POST") {
    if (run.view.status === "running") {
      const end = new Date().toISOString();
      Object.assign(run.view, { status: "cancelled", finishedAt: end, updatedAt: end, error: { code: "cancelled", message: "the caller cancelled the run", retryable: false } });
      for (const wake of [...run.waiters]) wake();
    }
    return json(run.view, 202);
  }
  return problem(404, "not_found", "no such path");
}
const byActivity = (a: Stored, b: Stored) => b.conversation.lastActivityAt.localeCompare(a.conversation.lastActivityAt);

async function create(kind: "chat" | "thread", request: Request, caller: Caller, team?: string): Promise<Response> {
  const input = await body(request);
  const agentId = need(input.agentId, "agentId");
  const content = need(input.content, "content");
  const clientRequestId = need(input.clientRequestId, "clientRequestId");
  const agent = agents.get(agentId);
  if (!agent) throw new HttpError(404, "unknown_agent", `there is no agent "${agentId}"`);
  if (team && agent.team !== team) throw new HttpError(400, "invalid", `the agent "${agentId}" is not in the room "${team}"`);
  const decision = canInvoke(agent, caller);
  if (!decision.allow) throw new HttpError(403, decision.reason, decision.message);
  const key = `${caller.principal}\n${clientRequestId}`;
  const existing = created.get(key);
  if (existing) return json({ conversation: store.get(existing)!.conversation, created: false });
  if (input.persona && !agent.personas.some((p) => p.id === input.persona)) throw new HttpError(400, "unknown_persona", `the agent "${agentId}" has no persona "${input.persona}"`);

  const members: Person[] = [];
  for (const principal of (input.members ?? []) as string[]) {
    const p = people.get(principal.toLowerCase()) ?? { principal: principal.toLowerCase(), name: null };
    const dp = devPeople.find((d) => d.principal === p.principal);
    if (!dp || !canInvoke(agent, { ...dp, userId: dp.principal.slice(5) }).allow) {
      throw new HttpError(403, "member_cannot_invoke", `${p.name ?? p.principal} cannot invoke "${agentId}"`);
    }
    members.push(p);
  }
  const s = newConversation(kind, agent, person(caller), new Date(), { title: input.title, persona: input.persona ?? null, members });
  created.set(key, s.conversation.id);
  const message = personSays(s, person(caller), content);
  s.inputs.set(key, message);
  return json({ conversation: s.conversation, created: true }, 201);
}

async function waitFor(s: Stored, after: number, seconds: number, signal: AbortSignal): Promise<void> {
  if (seconds <= 0 || s.seq > after) return;
  await new Promise<void>((done) => {
    const timer = setTimeout(finish, seconds * 1000);
    function finish() {
      clearTimeout(timer);
      s.waiters.delete(check);
      done();
    }
    // A new message or another change (the status of the turn, the members) answers early. The contract
    // promises only "at the first new message or at the end"; the app works with both.
    const check = () => finish();
    s.waiters.add(check);
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function route(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const p = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const m = request.method;

  if (url.pathname === "/config.json") {
    return json({ auth: "dev", devPeople });
  }
  if (url.pathname === "/healthz") return json({ ok: true });
  if (p[0] !== "v1") return serveStatic(url.pathname);

  const caller = callerOf(request);
  const at = (...parts: string[]) => p.length === parts.length + 1 && parts.every((x, i) => x === "*" || x === p[i + 1]);

  if (m === "GET" && at("me")) return json({ principal: caller.principal, name: caller.name, groups: caller.groups, roles: caller.roles });
  if (m === "GET" && at("people")) {
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    return json({ people: [...people.values()].filter((x) => !q || (x.name ?? "").toLowerCase().includes(q) || x.principal.includes(q)) });
  }
  if (m === "GET" && at("agents")) return json({ agents: [...agents.values()].filter((a) => canInvoke(a, caller).allow).map(publicView) });
  if (m === "GET" && at("directory")) {
    return json({ agents: [...agents.values()].map((a) => ({ id: a.id, displayName: a.displayName, description: a.description, team: a.team, canInvoke: canInvoke(a, caller).allow })) });
  }
  if (m === "GET" && at("agents", "*")) {
    // The page of an agent (docs/api.md, "AgentDetail"), simplified: no pool descriptions, instructions for invokers.
    const agent = agents.get(p[2]!);
    if (!agent) throw new HttpError(404, "not_found", `there is no agent "${p[2]}"`);
    const raw = agent.raw;
    const invoke = canInvoke(agent, caller);
    const maintain = isSponsor(agent, caller) ? { allow: true } : { allow: false, reason: "not_maintainer", message: `you are not a maintainer of "${agent.id}"` };
    const readInstructions = invoke.allow || maintain.allow || isAuditor(caller);
    const person = (id: string) => people.get(`user:${id.toLowerCase()}`) ?? { principal: `user:${id.toLowerCase()}`, name: null };
    const list = (x: any) => ({ people: (x?.users ?? []).map(person), groups: (x?.groups ?? []).map((g: string) => ({ id: g.toLowerCase(), member: caller.groups.includes(g.toLowerCase()) })) });
    const text = (persona?: { id: string; description: string }) =>
      readInstructions ? `You are the agent "${agent.displayName}" (${agent.id}) of Agent Plane.
${agent.description}${persona ? `
Persona: ${persona.id}. ${persona.description}` : ""}
` : null;
    const upstreams = [...new Set((raw.grants ?? []).map((g: any) => String(g.upstream)))];
    return json({
      agent: {
        id: agent.id, displayName: agent.displayName, description: agent.description, team: agent.team, visibility: agent.visibility,
        sponsors: agent.sponsors.map(person), maintainers: list(raw.maintainers), invoke: list(raw.invoke),
        personas: agent.personas.map((x, i) => ({ ...x, default: i === 0, instructions: text(x) })),
        instructions: agent.personas.length === 0 ? text() : null,
        runPersonas: runPersonas(agent).map((x, i) => ({ id: x.id, description: x.description, default: i === 0 })),
        grants: (raw.grants ?? []).map((g: any) => ({ upstream: g.upstream, maxTier: g.maxTier, note: g.note ?? null, tools: `${g.upstream}__*` })),
        mcp: upstreams.length ? { servers: { default: { gateway: "default", tools: upstreams.map((u) => `${u}__*`) } } } : null,
        environments: Object.entries(raw.environments ?? {}).map(([name, env]: [string, any]) => ({ name, current: name === "dev", pools: (env.pools ?? []).map((id: string) => ({ id, description: null })) })),
      },
      access: { invoke, maintain, readInstructions },
    });
  }
  if (m === "GET" && at("agents", "*", "personas", "*")) {
    const agent = agents.get(p[2]!);
    if (!agent || !canInvoke(agent, caller).allow) throw new HttpError(404, "not_found", "no such agent");
    const list = runPersonas(agent);
    const persona = list.find((x) => x.id === p[4]);
    if (!persona) throw new HttpError(404, "not_found", `the agent "${agent.id}" has no run persona "${p[4]}"`);
    return json({ agent: agent.id, id: persona.id, kind: "run", description: persona.description, default: list[0] === persona, inputSchema: persona.input, outputSchema: persona.output, limits: persona.limits, model: null, models: [], tools: {} });
  }
  if (p[1] === "runs") return runRoute(request, caller, p, url);
  if (m === "GET" && at("agents", "*", "access")) {
    const agent = agents.get(p[2]!);
    if (!agent) throw new HttpError(404, "not_found", `there is no agent "${p[2]}"`);
    const invoke = canInvoke(agent, caller);
    const maintain = isSponsor(agent, caller) ? { allow: true } : { allow: false, reason: "not_maintainer", message: `you are not a maintainer of "${agent.id}"` };
    return json({ agent: agent.id, principal: caller.principal, invoke, maintain });
  }

  if (at("chats")) {
    if (m === "POST") return create("chat", request, caller);
    if (m === "GET") {
      const chats = [...store.values()].filter((s) => s.conversation.kind === "chat" && s.conversation.members.some((x) => x.principal === caller.principal)).sort(byActivity);
      return json({ chats: chats.map((s) => s.conversation) });
    }
  }
  if (m === "POST" && at("chats", "*", "members")) {
    const s = readable(p[2]!, caller);
    if (s.conversation.kind !== "chat") throw new HttpError(400, "invalid", "only a chat has members");
    if (!s.conversation.members.some((x) => x.principal === caller.principal)) throw new HttpError(403, "not_member", "only a member can add members");
    const principal = need((await body(request)).principal, "principal").toLowerCase();
    if (!s.conversation.members.some((x) => x.principal === principal)) {
      const dp = devPeople.find((d) => d.principal === principal);
      const agent = agents.get(s.conversation.agentId)!;
      if (!dp || !canInvoke(agent, { ...dp, userId: dp.principal.slice(5) }).allow) {
        throw new HttpError(403, "member_cannot_invoke", `${dp?.name ?? principal} cannot invoke "${agent.id}"`);
      }
      s.conversation.members.push(people.get(principal) ?? { principal, name: null });
      notify(s);
    }
    return json({ conversation: s.conversation });
  }
  if (m === "DELETE" && at("chats", "*", "members", "*")) {
    const s = readable(p[2]!, caller);
    const principal = p[4]!.toLowerCase();
    const self = principal === caller.principal;
    if (!self && s.conversation.createdBy.principal !== caller.principal) throw new HttpError(403, "not_creator", "only the creator can remove another member");
    s.conversation.members = s.conversation.members.filter((x) => x.principal !== principal);
    notify(s);
    return json({ conversation: s.conversation });
  }

  if (m === "GET" && at("rooms")) {
    const teams = new Map<string, Agent[]>();
    for (const a of agents.values()) if (canInvoke(a, caller).allow) teams.set(a.team, [...(teams.get(a.team) ?? []), a]);
    return json({ rooms: [...teams].map(([team, list]) => ({ team, agents: list.map(publicView) })) });
  }
  if (at("rooms", "*", "threads")) {
    const team = p[2]!;
    if (m === "POST") return create("thread", request, caller, team);
    if (m === "GET") {
      const threads = [...store.values()].filter((s) => s.conversation.kind === "thread" && s.conversation.team === team && canRead(s, caller)).sort(byActivity);
      return json({ threads: threads.map((s) => s.conversation) });
    }
  }

  if (m === "GET" && at("conversations", "*")) return json({ conversation: readable(p[2]!, caller).conversation });
  if (m === "POST" && at("conversations", "*", "interrupt")) {
    const s = readable(p[2]!, caller);
    if (!canWrite(s, caller)) throw new HttpError(403, "not_member", "you cannot write in this conversation");
    if (!s.stop) throw new HttpError(409, "not_working", "the agent is not working");
    const promptId = s.turn.promptId;
    s.stop(caller.principal);
    return json({ interrupted: true, promptId });
  }
  if (at("conversations", "*", "messages") || at("conversations", "*", "inputs")) {
    const s = readable(p[2]!, caller);
    if (m === "GET" && p[3] === "messages") {
      const after = Number(url.searchParams.get("after") ?? 0) || 0;
      const wait = Math.max(0, Math.min(25, Number(url.searchParams.get("wait") ?? 0) || 0));
      await waitFor(s, after, wait, request.signal);
      const messages = s.messages.filter((x) => x.seq > after);
      const activity = s.activity.filter((x) => x.seq > after);
      return json({ messages, activity, turn: s.turn, cursor: Math.max(after, s.seq), conversation: s.conversation });
    }
    if (m === "POST") {
      if (!canWrite(s, caller)) throw new HttpError(403, "not_visible", "you cannot write in this conversation");
      const input = await body(request);
      const content = need(input.content, "content");
      const key = `${caller.principal}\n${need(input.clientRequestId, "clientRequestId")}`;
      const first = s.inputs.get(key);
      if (first) return json({ message: first, created: false });
      const message = personSays(s, person(caller), content);
      s.inputs.set(key, message);
      return json({ message, created: true }, 201);
    }
  }
  throw new HttpError(m === "GET" ? 404 : 405, m === "GET" ? "not_found" : "method_not_allowed", "no such path");
}

const DIST = join(WEB, "dist");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };
function serveStatic(pathname: string): Response {
  if (!existsSync(DIST)) return fail(404, "not_found", "no such path (build the app with bun run build, or use bun run dev)");
  const file = resolve(DIST, `.${pathname}`);
  const target = file.startsWith(DIST) && existsSync(file) && statSync(file).isFile() ? file : join(DIST, "index.html");
  const ext = target.slice(target.lastIndexOf("."));
  return new Response(Bun.file(target), { headers: { "content-type": TYPES[ext] ?? "application/octet-stream" } });
}

Bun.serve({
  hostname: HOST,
  port: PORT,
  idleTimeout: 60,
  async fetch(request) {
    try {
      return await route(request);
    } catch (cause) {
      if (cause instanceof HttpError) return fail(cause.status, cause.code, cause.message);
      console.error(cause);
      return fail(500, "internal", String(cause));
    }
  },
});
console.log(`Agent Plane mock: http://${HOST}:${PORT} (${agents.size} agents from ${REGISTRY}, ${devPeople.length} dev people)`);
