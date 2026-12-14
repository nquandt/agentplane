/**
 * The Sand API as Agent Plane uses it (sand `docs/agent-host.md`, sections 11 and 15).
 *
 * Agent Plane is a client of the public Sand API with an app-only token that has the role `Sand.AgentHost`. Each call
 * names the owner: the agent (`x-sand-owner: agent:<identity>`), or, for a run that a person owns (R-7), the person
 * (`x-sand-on-behalf-of: <object ID>`, and no `x-sand-owner`). It names the actor (`x-sand-actor`,
 * `x-sand-actor-name`) and the services before Agent Plane (`x-via`). Sand keeps the transcript; Agent Plane keeps
 * references to it and reads it through this interface. It never copies it.
 *
 * - `HttpSandClient`: the real Sand.
 * - `FakeSand`: in memory, for the tests and a local computer. It has Sand's item shapes and answers after a delay.
 */

import type { SessionPolicy } from "./runs/policy.ts";

/**
 * Whose work a call is (sand docs/agent-host.md, sections 3 and 15). The same on every call of one session: Sand
 * finds a session of a person only through the same person and the same origin (the first service of `x-via`).
 */
export interface SandOwner {
  /** The agent's Sand identity. The owner is `agent:<identity>`, unless `onBehalfOf` is set. */
  identity: string;
  /** R-7: the object ID of the person who owns the work. Sent as `x-sand-on-behalf-of`, with no `x-sand-owner`. */
  onBehalfOf?: string | null;
  /** The services before Agent Plane, first to last (`x-via`; platform ADR 0015, decision 2). Empty: none. */
  via?: readonly string[];
}

export interface CreateSessionInput extends SandOwner {
  actor: string;
  actorName?: string | null;
  title: string;
  /** Labels on the Sand session. Sand accepts only the prefix `agentplane.` from a host. */
  labels: Record<string, string>;
  /**
   * The Switchboard profile of the persona. Not sent: Sand's `POST /v1/sessions` has no field for it (Sand 0.19 calls
   * an existing Switchboard by URL, and the gateway decides the tools by the agent identity). The fake keeps it.
   */
  switchboardProfile?: string;
  /** Extra system instructions for the harness (Sand's `instructions`, at most 32 KiB). */
  instructions?: string;
  /** The MCP servers of the session (Sand's `mcp.servers`, docs/mcp.md). Only with a new sandbox. */
  mcp?: { servers: Record<string, SandMcpServer> };
  /** The model of this session (`<provider>/<model>`). Not set: the deployment's model, else Sand's default. */
  model?: string;
  /** Sand S5 (sand 0.23.0 and later): a deadline and a turn limit. Older Sand refuses the field (400). */
  limits?: { timeoutSeconds?: number; maxTurns?: number };
  /**
   * The Git and pull-request policy of the new sandbox (Sand R-15, nquandt/sand #245; docs/git.md "The policy of a
   * session"). Each run sends one; a chat sends none.
   */
  policy?: SessionPolicy;
  /**
   * Who answers the agent's questions (Sand E6, docs/elicitation.md section 3.4). A chat or a thread sends `parent`:
   * Agent Plane is the parent, lists the open requests and sends the answer of a person (`requests`, `answerRequest`).
   * A run sends `off`: the agent has no `ask` tool, decides, and says its choice. A Sand before 0.33.0 ignores the field.
   */
  questions?: { route: "off" | "parent" };
  clientRequestId: string;
}

/** A gateway entry of Sand's MCP settings (Sand docs/mcp.md, "`gateway`"). */
export interface SandMcpServer {
  gateway: string;
  path?: string;
  /** Tool patterns, for example `github__*`. */
  tools?: string[];
  /** Sand checks calls against this entry's `tools`, including calls through the gateway meta-tool. */
  enforce?: boolean;
}

/** Sand's feature required to enforce the gateway tool patterns on a session. */
export const MCP_TOOL_ENFORCEMENT_FEATURE = "mcp-tool-enforcement";

export interface SandSessionRef {
  sandboxId: string;
  sessionId: string;
}

export interface SendPromptInput extends SandOwner {
  sessionId: string;
  actor: string;
  actorName?: string | null;
  content: string;
  clientRequestId: string;
}

/** Stop the running turn of a session (sand `POST /v1/sessions/<id>/interrupt`). */
export interface InterruptInput extends SandOwner {
  sessionId: string;
  actor: string;
  actorName?: string | null;
  /** 8 to 128 characters. A retry with the same ID gets the first result. */
  clientRequestId: string;
}

export interface ReadInput extends SandOwner {
  sessionId: string;
  /** The reader, for Sand's audit. Optional on a read. */
  actor?: string;
}

export interface SandEvent {
  seq: number;
  type: string;
  actor?: string;
  data: Record<string, unknown>;
}

/** A transcript item as Sand stores it (sand `src/contract/session.ts`, `Item`). Only the fields that Agent Plane reads. */
export type SandItem =
  | { kind: "user_message"; id: string; text: string; author?: string; promptId?: string }
  | { kind: "assistant_message"; id: string; text: string }
  | { kind: string; id: string; [field: string]: unknown };

/** One element of `GET /v1/sessions/<id>/items`. `lastSeq` grows when Sand changes the item. */
export interface SandStoredItem {
  item: SandItem;
  firstSeq: number;
  lastSeq: number;
  promptId: string | null;
}

/** A prompt that is not finished: queued or processing (Sand's `queue` in the session snapshot). */
export interface SandOpenPrompt {
  id: string;
  author: string;
  content: string;
  status: "queued" | "processing";
  createdAt: string;
}

export interface SandTranscript {
  /** The items with `lastSeq` > after, in order. */
  items: SandStoredItem[];
  /** The prompts that are not finished, the first one first. */
  open: SandOpenPrompt[];
  /** The last prompt, if it failed. */
  failedPromptId: string | null;
  /** Why the last prompt failed (Sand's `failure.error`, redacted by Sand), when it failed. */
  failureError?: string | null;
  /** Sand's session status, for example "starting", "idle", "running" or "failed". */
  sessionStatus: string;
  /**
   * Sand E8a: the session is parked. The agent waits for the answers of its open requests; its sandbox is stopped and
   * an answer starts it again. Not there: not parked (or a Sand before 0.33.0).
   */
  parked?: boolean;
  /** The last seq of the session's log. */
  lastSeq: number;
}

export type PromptWaitStatus = "running" | "done" | "failed" | "cancelled" | "interrupted";

/** One question of a request (sand `AgentRequest.questions`). */
export interface SandQuestion {
  id: string;
  header?: string;
  text: string;
  options: string[];
  multiSelect: boolean;
  defaults?: string[];
  /** True: an empty answer is valid. */
  optional?: boolean;
}

/** A field of an HTML form of the agent (sand `FormField`, Sand E5). */
export interface SandFormField {
  name: string;
  label: string;
  kind: "choice" | "text";
  multi: boolean;
  required: boolean;
  options?: { value: string; label: string }[];
  other: boolean;
  multiline: boolean;
  defaults: string[];
}

/** What the agent asks (sand `AgentRequest`, docs/elicitation.md section 3.1). */
export interface SandAgentRequest {
  id: string;
  toolCallItemId?: string;
  kind: "permission" | "question" | "choice" | "plan";
  title: string;
  options?: string[];
  allowOther?: boolean;
  questions?: SandQuestion[];
  form?: { html?: string; fields: SandFormField[] };
}

/** A request of a session (sand `OpenRequest`, `GET /v1/sessions/<id>/requests`). */
export interface SandRequest {
  id: string;
  promptId: string | null;
  request: SandAgentRequest;
  status: "open" | "resolved" | "canceled";
  createdAt: string;
  resolvedAt: string | null;
}

/** The answer to a question (sand `RequestDecision` of type `answer`). */
export interface SandAnswer {
  type: "answer";
  /** One value list for each question, in order. */
  values: string[][];
  /** A form: the values by field name. */
  fields?: Record<string, string | string[]>;
}

export interface AnswerRequestInput extends SandOwner {
  sessionId: string;
  requestId: string;
  actor: string;
  actorName?: string | null;
  resolution: SandAnswer;
  /** 8 to 128 characters. A retry with the same ID gets the first result. */
  clientRequestId: string;
}

export interface SandClient {
  /** Features advertised by Sand's public `GET /v1/version`. */
  supportsFeature(feature: string): Promise<boolean>;
  createSession(input: CreateSessionInput): Promise<SandSessionRef>;
  /** Queue a prompt. A retry with the same `clientRequestId` gets the first result. */
  sendPrompt(input: SendPromptInput): Promise<{ promptId: string }>;
  /** The transcript after `after`, and the state of the prompts. */
  transcript(input: ReadInput & { after: number }): Promise<SandTranscript>;
  /**
   * Wait until the prompt ends or the time ends (Sand's long poll, at most 25 s). `untilInput`: also when the prompt has
   * an open request (Sand's `until=input`, 0.33.0 and later; an older Sand ignores it).
   */
  waitPrompt(input: ReadInput & { promptId: string; timeoutSeconds: number; untilInput?: boolean; signal?: AbortSignal }): Promise<{ status: PromptWaitStatus }>;
  /**
   * The requests of a session (sand `GET /v1/sessions/<id>/requests`, E2, 0.33.0 and later). `open`: only the open
   * ones. A Sand before 0.33.0 has no such path (404).
   */
  requests(input: ReadInput & { status?: "open" }): Promise<SandRequest[]>;
  /**
   * Answer an open request as the parent (sand `POST /v1/sessions/<id>/requests/<request ID>`), with the person as
   * the actor. Sand checks the answer: `400 invalid_answer` with the reason; `409` when the request is not open.
   */
  answerRequest(input: AnswerRequestInput): Promise<{ delivered: boolean; parked: boolean }>;
  /** Phase 1: the log of a session after `after`. */
  events(input: ReadInput & { after: number }): Promise<{ events: SandEvent[]; cursor: number }>;
  /**
   * Stop the running turn: Sand sends `turn.interrupt` to the harness, and the prompt ends as canceled. A 409 SandError
   * when no prompt runs.
   */
  interrupt(input: InterruptInput): Promise<{ interrupted: true }>;
  /** Remove a queued prompt (sand `DELETE /v1/sessions/<id>/prompts/<prompt ID>`). A 409 SandError when it is not queued. */
  cancelPrompt(input: ReadInput & { promptId: string; actor: string }): Promise<void>;
  /** Archive the session (sand `PATCH /v1/sessions/<id>` with `archived: true`): Sand stops its sandbox. */
  archiveSession(input: ReadInput & { actor: string }): Promise<void>;
  /**
   * Delete a sandbox (sand `DELETE /v1/sandboxes/<id>`): Sand removes its cloud sandbox, revokes its tokens and removes
   * its record. Only a sandbox of this host and owner. A 404 SandError when it is not there (any more).
   */
  deleteSandbox(input: SandOwner & { sandboxId: string; actor: string }): Promise<void>;
}

export class SandError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Sand's `error.code` (for example `grant_required`), when Sand gave one. */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "SandError";
  }
}

/** Sand's ID of the transcript item of a prompt (`u_<prompt ID>`, sand `src/control/sessions/store.ts`). */
export const userItemId = (promptId: string) => `u_${promptId}`;

// ------------------------------------------------------------------ the fake

interface FakePrompt extends SandOpenPrompt {
  actorName: string | null;
  final: "completed" | "failed" | "canceled" | null;
  timer?: ReturnType<typeof setTimeout>;
  error?: string;
}

interface FakeRequest extends SandRequest {
  resolution: SandAnswer | null;
  resolvedBy: string | null;
}

interface FakeSession {
  identity: string;
  /** `agent:<identity>`, or `user:<object ID>` for a session of a person (R-7). */
  owner: string;
  /** The services of `x-via` at the create. */
  via: readonly string[];
  ref: SandSessionRef;
  title: string;
  labels: Record<string, string>;
  switchboardProfile?: string;
  instructions?: string;
  mcp?: CreateSessionInput["mcp"];
  model?: string;
  limits?: CreateSessionInput["limits"];
  policy?: CreateSessionInput["policy"];
  questions?: CreateSessionInput["questions"];
  archived: boolean;
  events: SandEvent[];
  /** By item ID. */
  items: Map<string, SandStoredItem>;
  prompts: FakePrompt[];
  receipts: Map<string, string>;
  listeners: Set<() => void>;
  /** The requests of the agent (questions), oldest first. */
  requests: FakeRequest[];
  /** E8a: the prompt whose questions the parked session waits for; null: not parked. */
  parked: string | null;
}

export interface FakeSandOptions {
  /** The identities that this host may own (`agentHost.identities`). Empty: all. */
  identities?: readonly string[];
  /** Sand features available to this fake. Defaults to the current feature set used by Agent Plane. */
  features?: readonly string[];
  /** The time of the fake turn, in ms. Default 1500. */
  delayMs?: number;
  /** No timers: a turn ends only when the test calls `finish` (deterministic tests). */
  manual?: boolean;
  /**
   * Make the answer to a prompt (it may call the output tools first, as an agent does). Return null to make the
   * prompt fail.
   */
  answer?: (prompt: FakePromptView) => string | null | Promise<string | null>;
  /** True: the turn of this prompt runs until it is interrupted (an agent at long work). */
  hold?: (prompt: FakePromptView) => boolean;
}

/**
 * Sand's check of an answer (sand `normalizeRequestAnswer`, src/control/sessions/api.ts, E2): the values as Sand
 * stores them, or the reason of a `400 invalid_answer`.
 */
export function checkAnswer(request: SandAgentRequest, answer: SandAnswer): { answer: SandAnswer } | { reason: string } {
  if (request.kind === "permission" || request.kind === "plan") return { reason: `"${request.kind}" requests need allow_once, allow_session, or deny` };
  if (request.form) {
    const formFields = request.form.fields;
    const supplied = answer.fields ?? {};
    const unknown = Object.keys(supplied).find((name) => !formFields.some((field) => field.name === name));
    if (unknown) return { reason: `"${unknown}" is not a field of this form` };
    if (answer.values.length !== 0 && answer.values.length !== formFields.length) return { reason: `expected one value list for each of the ${formFields.length} form fields` };
    const values: string[][] = [];
    const fields: Record<string, string | string[]> = {};
    for (let index = 0; index < formFields.length; index++) {
      const field = formFields[index]!;
      const incoming = supplied[field.name] ?? (answer.values.length ? answer.values[index] : undefined);
      const raw = incoming === undefined ? [] : Array.isArray(incoming) ? incoming : [incoming];
      if (field.kind === "text" && raw.length > 1) return { reason: `field "${field.name}" accepts one text value` };
      const selected: string[] = [];
      for (const value of raw) {
        if (value.trim() === "") continue;
        if (field.kind === "choice") {
          const option = (field.options ?? []).find((entry) => entry.value.toLowerCase() === value.toLowerCase() || entry.label.toLowerCase() === value.toLowerCase());
          if (!option && !field.other) return { reason: `"${value}" is not an option for field "${field.name}"` };
          selected.push(option?.value ?? value);
        } else selected.push(value);
      }
      if (field.required && selected.length === 0) return { reason: `field "${field.name}" needs an answer` };
      if (!field.multi && selected.length > 1) return { reason: `field "${field.name}" accepts one value` };
      values.push(selected);
      if (selected.length > 0) fields[field.name] = field.multi ? selected : selected[0]!;
    }
    return { answer: { type: "answer", values, fields } };
  }
  const questions = request.questions ?? [];
  const count = questions.length || 1;
  let values = answer.values;
  if (answer.fields) {
    const allowed = new Set(questions.flatMap((question, index) => [question.id, String(index + 1)]));
    if (questions.length === 0) allowed.add("1");
    const unknown = Object.keys(answer.fields).find((key) => !allowed.has(key));
    if (unknown) return { reason: `"${unknown}" is not a question ID or number` };
    if (values.length !== 0 && values.length !== count) return { reason: `expected one value list for each of the ${count} questions` };
    values = Array.from({ length: count }, (_, index) => {
      const value = answer.fields![questions[index]?.id ?? String(index + 1)] ?? answer.fields![String(index + 1)];
      return value === undefined ? [] : Array.isArray(value) ? value : [value];
    });
  }
  if (values.length !== count) return { reason: `expected one value list for each of the ${count} question${count === 1 ? "" : "s"}` };
  for (let index = 0; index < count; index++) {
    const given = values[index]!;
    const question = questions[index];
    const options = question?.options ?? request.options ?? [];
    if (question?.optional !== true && !given.some((value) => value.trim() !== "")) return { reason: `question ${index + 1} needs an answer` };
    if (question?.multiSelect !== true && given.filter((value) => value.trim() !== "").length > 1) return { reason: `question ${index + 1} accepts one value` };
    for (const value of given) {
      if (value.trim() !== "" && !options.includes(value) && request.allowOther !== true) return { reason: `"${value}" is not an option for question ${index + 1}` };
    }
  }
  return { answer: { ...answer, values } };
}

/** The question of the fake agent when a prompt has "ask me" (a local run without Sand). */
const FAKE_QUESTION: Omit<SandAgentRequest, "id"> = {
  kind: "question",
  title: "Which environment do you mean?",
  questions: [{ id: "environment", header: "Environment", text: "Which environment do you mean?", options: ["dev", "test", "prod"], multiSelect: false }],
  allowOther: true,
};

/** What the fake's `answer` and `hold` see of a prompt. */
export interface FakePromptView {
  content: string;
  actor: string;
  actorName: string | null;
  promptId: string;
  sessionId: string;
  labels: Record<string, string>;
}

function fakeAnswer(prompt: FakePromptView): string {
  const who = prompt.actorName ?? prompt.actor;
  const agent = prompt.labels["agentplane.agent"] ?? "the agent";
  const quote = prompt.content.length > 300 ? `${prompt.content.slice(0, 300)}...` : prompt.content;
  return [
    `Hello **${who}**. This is a fake answer from *${agent}*.`,
    "",
    quote
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n"),
    "",
    `- Asked by: ${who} (\`${prompt.actor}\`)`,
    `- Prompt: \`${prompt.promptId}\``,
    "",
    "Set `AGENTPLANE_SAND_URL` to talk to a real agent on Sand.",
  ].join("\n");
}

/** An in-memory Sand with the rules and the shapes of the agent host that matter to Agent Plane. */
export class FakeSand implements SandClient {
  readonly sessions = new Map<string, FakeSession>();
  private readonly creates = new Map<string, SandSessionRef>();
  private next = 1;
  private readonly identities: readonly string[];
  private readonly features: readonly string[];
  private readonly delayMs: number;
  private readonly manual: boolean;
  private readonly answer: NonNullable<FakeSandOptions["answer"]>;
  private readonly hold: FakeSandOptions["hold"];

  constructor(options: FakeSandOptions | readonly string[] = {}) {
    const settings: FakeSandOptions = Array.isArray(options) ? { identities: options as readonly string[] } : (options as FakeSandOptions);
    this.identities = settings.identities ?? [];
    this.features = settings.features ?? [MCP_TOOL_ENFORCEMENT_FEATURE];
    this.delayMs = settings.delayMs ?? 1500;
    this.manual = settings.manual ?? false;
    this.answer = settings.answer ?? fakeAnswer;
    this.hold = settings.hold;
  }
  async supportsFeature(feature: string): Promise<boolean> {
    return this.features.includes(feature);
  }


  /** The fake answer of a chat (for a wrapper of `answer`). */
  defaultAnswer(prompt: FakePromptView): string {
    return fakeAnswer(prompt);
  }

  /** Sand's rule for `x-sand-actor`: `user:<object ID>` or `agent:<id>`, else 400 (sand `parseActor`). */
  private checkActor(actor: string | undefined) {
    if (actor === undefined) return;
    const user = /^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actor);
    if (!user && !/^agent:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(actor)) {
      throw new SandError(400, 'the header x-sand-actor must be "user:<object ID>" or "agent:<id>"');
    }
  }

  private checkIdentity(identity: string) {
    if (this.identities.length > 0 && !this.identities.includes(identity)) {
      throw new SandError(403, `the identity "${identity}" is not in the list of this host`);
    }
  }

  /** The owner of a call as Sand reads it: the person of `x-sand-on-behalf-of`, else `agent:<identity>`. */
  private ownerOf(owner: SandOwner): string {
    return owner.onBehalfOf ? `user:${owner.onBehalfOf.toLowerCase()}` : `agent:${owner.identity}`;
  }

  /**
   * Sand's lookup of a session: the same owner; for a person, also the same origin (the first service of `x-via`;
   * sand docs/agent-host.md section 15). Another is a 404.
   */
  private session(owner: SandOwner, sessionId: string): FakeSession {
    if (!owner.onBehalfOf) this.checkIdentity(owner.identity);
    const session = this.sessions.get(sessionId);
    const otherOrigin = Boolean(owner.onBehalfOf) && (session?.via[0] ?? null) !== (owner.via?.[0] ?? null);
    if (!session || session.identity !== owner.identity || session.owner !== this.ownerOf(owner) || otherOrigin) {
      throw new SandError(404, "no such session");
    }
    return session;
  }

  private log(session: FakeSession, type: string, actor: string | undefined, data: Record<string, unknown>): number {
    const seq = session.events.length + 1;
    session.events.push({ seq, type, actor, data });
    return seq;
  }

  private upsert(session: FakeSession, item: SandItem, promptId: string | null, actor?: string) {
    const seq = this.log(session, "item.upsert", actor, { item });
    const found = session.items.get(item.id);
    session.items.set(item.id, { item, firstSeq: found?.firstSeq ?? seq, lastSeq: seq, promptId });
  }

  private changed(session: FakeSession) {
    for (const listener of [...session.listeners]) listener();
  }

  /** Start the next queued prompt if none is in progress; answer it after the delay. */
  private dispatch(session: FakeSession) {
    if (session.prompts.some((prompt) => prompt.status === "processing" && !prompt.final)) return;
    const prompt = session.prompts.find((entry) => entry.status === "queued" && !entry.final);
    if (!prompt) return;
    prompt.status = "processing";
    this.log(session, "prompt.started", prompt.author, { promptId: prompt.id });
    this.upsert(session, { kind: "user_message", id: userItemId(prompt.id), text: prompt.content, author: prompt.author, promptId: prompt.id }, prompt.id, prompt.author);
    // The turn's work: a tool call that runs until the answer, and a failed gateway tool when the prompt names GitHub.
    const read = { kind: "tool_call", id: `t_${prompt.id}`, name: "read", detail: { type: "read", path: "README.md" } };
    this.upsert(session, { ...read, status: "running" }, prompt.id);
    if (/github/i.test(prompt.content)) {
      this.upsert(
        session,
        { kind: "tool_call", id: `g_${prompt.id}`, name: "github__get_me", status: "failed", detail: { type: "other", input: {} }, error: "no tool github__get_me" },
        prompt.id,
      );
    }
    this.changed(session);
    if (this.manual || this.hold?.(this.view(session, prompt))) return;
    // A local run: "ask me" in the prompt makes the agent ask a question first; the answer ends the turn.
    if (/\bask me\b/i.test(prompt.content) && session.questions?.route !== "off") {
      prompt.timer = setTimeout(() => this.openRequest(session, prompt, FAKE_QUESTION), this.delayMs);
      return;
    }
    prompt.timer = setTimeout(() => void this.end(session, prompt), this.delayMs);
  }

  private openRequest(session: FakeSession, prompt: FakePrompt, request: Omit<SandAgentRequest, "id"> & { id?: string }): string {
    const id = request.id ?? `req-${this.next++}`;
    session.requests.push({ id, promptId: prompt.id, request: { ...request, id }, status: "open", createdAt: new Date().toISOString(), resolvedAt: null, resolution: null, resolvedBy: null });
    this.log(session, "request.opened", undefined, { requestId: id });
    this.changed(session);
    return id;
  }

  private processing(sessionId: string): { session: FakeSession; prompt: FakePrompt } {
    const session = this.sessions.get(sessionId);
    const prompt = session?.prompts.find((entry) => entry.status === "processing" && !entry.final);
    if (!session || !prompt) throw new Error(`the fake session "${sessionId}" has no processing prompt`);
    return { session, prompt };
  }

  /**
   * The agent asks (omp's `ask` tool): open a request on the processing prompt. A session with the route `off` has no
   * `ask` tool (Sand E6): an error. Returns the request ID.
   */
  ask(sessionId: string, request: Omit<SandAgentRequest, "id"> & { id?: string }): string {
    const { session, prompt } = this.processing(sessionId);
    if (session.questions?.route === "off") throw new Error(`the fake session "${sessionId}" has the question route "off": the agent has no ask tool`);
    return this.openRequest(session, prompt, request);
  }

  /** The agent (omp) cancels its open request (sand `request.closed`, outcome `canceled`). */
  cancelRequest(sessionId: string, requestId: string) {
    const session = this.sessions.get(sessionId);
    const request = session?.requests.find((entry) => entry.id === requestId && entry.status === "open");
    if (!session || !request) throw new Error(`no open request "${requestId}" in the fake session "${sessionId}"`);
    request.status = "canceled";
    request.resolvedAt = new Date().toISOString();
    this.log(session, "request.closed", undefined, { requestId, outcome: "canceled" });
    this.changed(session);
  }

  /** Sand E8a: park the session while its processing prompt waits for its open requests (status `paused`). */
  park(sessionId: string) {
    const { session, prompt } = this.processing(sessionId);
    if (!session.requests.some((entry) => entry.promptId === prompt.id && entry.status === "open")) throw new Error("not_waiting: no open request");
    session.parked = prompt.id;
    this.log(session, "session.parked", undefined, { promptId: prompt.id });
    this.changed(session);
  }

  /** The requests of a session as the fake keeps them, with the answers (for the tests). */
  requestsOf(sessionId: string): readonly FakeRequest[] {
    return this.sessions.get(sessionId)?.requests ?? [];
  }

  private view(session: FakeSession, prompt: FakePrompt): FakePromptView {
    return { content: prompt.content, actor: prompt.author, actorName: prompt.actorName, promptId: prompt.id, sessionId: session.ref.sessionId, labels: session.labels };
  }

  /**
   * Manual mode: end the processing prompt of a session with this text, or with the `answer` (null: it fails). An
   * answer that calls the output tools ends the turn when the returned promise settles.
   */
  finish(sessionId: string, text?: string | null): Promise<void> {
    const session = this.sessions.get(sessionId);
    const prompt = session?.prompts.find((entry) => entry.status === "processing" && !entry.final);
    if (!session || !prompt) throw new Error(`the fake session "${sessionId}" has no processing prompt`);
    return this.end(session, prompt, text);
  }

  /** Manual mode: activity in the session (a tool call that moves on), without the end of the turn. */
  touch(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`no fake session "${sessionId}"`);
    this.log(session, "item.upsert", undefined, { item: { kind: "tool_call", id: `touch_${session.events.length}`, name: "bash", status: "running" } });
  }

  /** The session is gone (its sandbox was lost): every call for it is a 404. */
  lose(sessionId: string) {
    const session = this.sessions.get(sessionId);
    for (const prompt of session?.prompts ?? []) clearTimeout(prompt.timer);
    this.sessions.delete(sessionId);
  }

  private end(session: FakeSession, prompt: FakePrompt, given?: string | null): Promise<void> {
    const text = given !== undefined ? given : this.answer(this.view(session, prompt));
    if (text instanceof Promise) {
      // The answer calls the output tools first; the turn may be interrupted in the meantime.
      return text.then(
        (value) => this.complete(session, prompt, value),
        () => this.complete(session, prompt, null),
      );
    }
    this.complete(session, prompt, text);
    return Promise.resolve();
  }

  /** The end of a prompt closes its open requests (canceled) and ends a park. */
  private closeRequests(session: FakeSession, prompt: FakePrompt) {
    for (const request of session.requests) {
      if (request.promptId !== prompt.id || request.status !== "open") continue;
      request.status = "canceled";
      request.resolvedAt = new Date().toISOString();
      this.log(session, "request.closed", undefined, { requestId: request.id, outcome: "canceled" });
    }
    if (session.parked === prompt.id) session.parked = null;
  }

  private complete(session: FakeSession, prompt: FakePrompt, text: string | null) {
    if (prompt.final || !this.sessions.has(session.ref.sessionId)) return;
    this.closeRequests(session, prompt);
    const read = { kind: "tool_call", id: `t_${prompt.id}`, name: "read", detail: { type: "read", path: "README.md" } };
    {
      if (text === null) {
        this.upsert(session, { ...read, status: "failed", error: "the fake turn failed" }, prompt.id);
        prompt.final = "failed";
        prompt.error = "the fake turn failed";
        this.log(session, "prompt.failed", undefined, { promptId: prompt.id, error: "the fake turn failed" });
      } else {
        this.upsert(session, { ...read, status: "completed" }, prompt.id);
        this.upsert(session, { kind: "assistant_message", id: `a_${prompt.id}`, text }, prompt.id);
        prompt.final = "completed";
        this.log(session, "prompt.completed", undefined, { promptId: prompt.id });
      }
      this.changed(session);
      this.dispatch(session);
    }
  }

  async cancelPrompt(input: ReadInput & { promptId: string; actor: string }): Promise<void> {
    const session = this.session(input, input.sessionId);
    const prompt = session.prompts.find((entry) => entry.id === input.promptId);
    if (!prompt) throw new SandError(404, "no such prompt");
    if (prompt.status !== "queued" || prompt.final) throw new SandError(409, "the prompt is not in the queue");
    prompt.final = "canceled";
    this.log(session, "prompt.cancelled", input.actor, { promptId: prompt.id });
    this.changed(session);
  }

  async archiveSession(input: ReadInput & { actor: string }): Promise<void> {
    const session = this.session(input, input.sessionId);
    session.archived = true;
    this.log(session, "session.archived", input.actor, {});
  }

  /** The sandboxes that were deleted, with the actor of each delete, in order. */
  readonly sandboxDeletes: { sandboxId: string; actor: string }[] = [];
  /** Tries of `deleteSandbox` so far, also the failed ones. */
  deleteTries = 0;
  /** The next this many deletes fail with 503 (Sand down). */
  failDeletes = 0;

  async deleteSandbox(input: SandOwner & { sandboxId: string; actor: string }): Promise<void> {
    if (!input.onBehalfOf) this.checkIdentity(input.identity);
    this.checkActor(input.actor);
    this.deleteTries += 1;
    if (this.failDeletes > 0) {
      this.failDeletes -= 1;
      throw new SandError(503, "Sand is not there");
    }
    const owner = this.ownerOf(input);
    const owned = [...this.sessions.values()].some(
      (session) =>
        session.owner === owner &&
        session.identity === input.identity &&
        session.ref.sandboxId === input.sandboxId &&
        (!input.onBehalfOf || (session.via[0] ?? null) === (input.via?.[0] ?? null)),
    );
    if (!owned || this.sandboxDeletes.some((entry) => entry.sandboxId === input.sandboxId)) throw new SandError(404, "no such sandbox");
    this.sandboxDeletes.push({ sandboxId: input.sandboxId, actor: input.actor });
  }

  async interrupt(input: InterruptInput): Promise<{ interrupted: true }> {
    const session = this.session(input, input.sessionId);
    const prompt = session.prompts.find((entry) => entry.status === "processing" && !entry.final);
    if (!prompt) throw new SandError(409, "there is no processing prompt to interrupt without a connected bridge");
    clearTimeout(prompt.timer);
    prompt.final = "canceled";
    this.closeRequests(session, prompt);
    for (const entry of session.items.values()) {
      const item = entry.item as { kind: string; status?: string };
      if (entry.promptId === prompt.id && item.kind === "tool_call" && item.status === "running") {
        this.upsert(session, { ...entry.item, status: "canceled" }, prompt.id);
      }
    }
    this.log(session, "prompt.interrupted", input.actor, { promptId: prompt.id });
    this.changed(session);
    this.dispatch(session);
    return { interrupted: true };
  }

  async createSession(input: CreateSessionInput): Promise<SandSessionRef> {
    if (!input.onBehalfOf) this.checkIdentity(input.identity);
    this.checkActor(input.actor);
    // S7: a session that a host makes for a person carries `policy.git` and `policy.repositories`.
    if (input.onBehalfOf && (!input.policy?.git || !input.policy.repositories)) {
      throw new SandError(400, 'a session that an agent host makes for a person needs "policy.git" and "policy.repositories"', "policy_required");
    }
    const owner = this.ownerOf(input);
    const key = `${owner}/${input.identity}/${input.clientRequestId}`;
    const found = this.creates.get(key);
    if (found) return found;
    const n = this.next++;
    const ref = { sandboxId: `sbx-${n}`, sessionId: `ses-${n}` };
    const session: FakeSession = {
      identity: input.identity,
      owner,
      via: [...(input.via ?? [])],
      ref,
      title: input.title,
      labels: input.labels,
      switchboardProfile: input.switchboardProfile,
      instructions: input.instructions,
      mcp: input.mcp,
      model: input.model,
      limits: input.limits,
      policy: input.policy,
      questions: input.questions,
      archived: false,
      events: [],
      items: new Map(),
      prompts: [],
      receipts: new Map(),
      listeners: new Set(),
      requests: [],
      parked: null,
    };
    this.log(session, "session.created", input.actor, { title: input.title, owner });
    this.sessions.set(ref.sessionId, session);
    this.creates.set(key, ref);
    return ref;
  }

  async sendPrompt(input: SendPromptInput) {
    this.checkActor(input.actor);
    const session = this.session(input, input.sessionId);
    const found = session.receipts.get(input.clientRequestId);
    if (found) return { promptId: found };
    const promptId = `prm-${this.next++}`;
    session.receipts.set(input.clientRequestId, promptId);
    session.prompts.push({
      id: promptId,
      author: input.actor,
      actorName: input.actorName ?? null,
      content: input.content,
      status: "queued",
      createdAt: new Date().toISOString(),
      final: null,
    });
    this.log(session, "prompt.queued", input.actor, { promptId, content: input.content });
    this.changed(session);
    this.dispatch(session);
    return { promptId };
  }

  async transcript(input: ReadInput & { after: number }): Promise<SandTranscript> {
    const session = this.session(input, input.sessionId);
    const items = [...session.items.values()].filter((entry) => entry.lastSeq > input.after).sort((a, b) => a.lastSeq - b.lastSeq);
    const open = session.prompts.filter((prompt) => !prompt.final).map(({ id, author, content, status, createdAt }) => ({ id, author, content, status, createdAt }));
    const last = session.prompts.at(-1);
    return {
      items: items.map((entry) => ({ ...entry })),
      open,
      failedPromptId: last?.final === "failed" ? last.id : null,
      failureError: last?.final === "failed" ? (last.error ?? null) : null,
      sessionStatus: session.parked ? "paused" : open.some((prompt) => prompt.status === "processing") ? "running" : "idle",
      ...(session.parked ? { parked: true } : {}),
      lastSeq: session.events.length,
    };
  }

  async requests(input: ReadInput & { status?: "open" }): Promise<SandRequest[]> {
    const session = this.session(input, input.sessionId);
    return session.requests
      .filter((entry) => !input.status || entry.status === input.status)
      .map(({ id, promptId, request, status, createdAt, resolvedAt }) => ({ id, promptId, request: structuredClone(request), status, createdAt, resolvedAt }));
  }

  /** The answers that Sand got, by `clientRequestId` (a retry gets the first result). */
  private readonly answerReceipts = new Map<string, { delivered: boolean; parked: boolean }>();

  async answerRequest(input: AnswerRequestInput): Promise<{ delivered: boolean; parked: boolean }> {
    this.checkActor(input.actor);
    const session = this.session(input, input.sessionId);
    const receipt = this.answerReceipts.get(`${input.sessionId}/${input.clientRequestId}`);
    if (receipt) return receipt;
    const request = session.requests.find((entry) => entry.id === input.requestId && entry.status === "open");
    if (!request) throw new SandError(409, "the request is not open", "conflict");
    const checked = checkAnswer(request.request, input.resolution);
    if ("reason" in checked) throw new SandError(400, checked.reason, "invalid_answer");
    request.status = "resolved";
    request.resolution = checked.answer;
    request.resolvedBy = input.actor;
    request.resolvedAt = new Date().toISOString();
    this.log(session, "request.resolved", input.actor, { requestId: request.id });
    // E8a: the last answer of a park starts the session again.
    const parked = session.parked !== null;
    if (parked && !session.requests.some((entry) => entry.promptId === session.parked && entry.status === "open")) session.parked = null;
    const result = { delivered: !parked, parked };
    this.answerReceipts.set(`${input.sessionId}/${input.clientRequestId}`, result);
    this.changed(session);
    // A local run (not manual): the agent goes on with the answer and ends its turn.
    const prompt = session.prompts.find((entry) => entry.id === request.promptId && !entry.final);
    if (!this.manual && prompt && !session.requests.some((entry) => entry.promptId === prompt.id && entry.status === "open")) {
      const chosen = checked.answer.values.flat().join(", ");
      prompt.timer = setTimeout(() => void this.end(session, prompt, `Thank you. I go on with **${chosen}**.`), this.delayMs);
    }
    return result;
  }

  async waitPrompt(input: ReadInput & { promptId: string; timeoutSeconds: number; untilInput?: boolean; signal?: AbortSignal }): Promise<{ status: PromptWaitStatus }> {
    const session = this.session(input, input.sessionId);
    const prompt = session.prompts.find((entry) => entry.id === input.promptId);
    if (!prompt) throw new SandError(404, "no such prompt");
    const status = (): PromptWaitStatus =>
      prompt.final === "completed" ? "done" : prompt.final === "failed" ? "failed" : prompt.final === "canceled" ? "interrupted" : "running";
    const input_ = () => !!input.untilInput && session.requests.some((entry) => entry.promptId === prompt.id && entry.status === "open");
    if (prompt.final || input_() || input.timeoutSeconds <= 0) return { status: status() };
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        session.listeners.delete(check);
        input.signal?.removeEventListener("abort", done);
        resolve();
      };
      const check = () => {
        if (prompt.final || input_()) done();
      };
      const timer = setTimeout(done, Math.min(input.timeoutSeconds, 25) * 1000);
      session.listeners.add(check);
      input.signal?.addEventListener("abort", done, { once: true });
    });
    return { status: status() };
  }

  async events(input: ReadInput & { after: number }) {
    const session = this.session(input, input.sessionId);
    const events = session.events.filter((event) => event.seq > input.after);
    return { events, cursor: session.events.length };
  }
}

// ------------------------------------------------------------------ the HTTP client

/** Gives an app-only access token for Sand's API. */
export type TokenProvider = () => Promise<string>;

/**
 * A token from a managed identity (or the Azure CLI on a computer) through `@azure/identity`, for the audience
 * `<audience>/.default`. Set `AZURE_CLIENT_ID` for a user-assigned managed identity.
 */
export async function azureTokenProvider(audience: string): Promise<TokenProvider> {
  const { DefaultAzureCredential } = await import("@azure/identity");
  const credential = new DefaultAzureCredential();
  const scope = `${audience.replace(/\/+$/, "")}/.default`;
  let cached: { token: string; until: number } | null = null;
  return async () => {
    if (cached && Date.now() < cached.until) return cached.token;
    const token = await credential.getToken(scope);
    if (!token) throw new SandError(401, `no token for the audience "${audience}"`);
    // Get a new token 5 minutes before the end.
    cached = { token: token.token, until: token.expiresOnTimestamp - 5 * 60_000 };
    return token.token;
  };
}

export interface HttpSandOptions {
  /** Sand's API, for example `https://sand.example.com`. */
  baseUrl: string;
  token: TokenProvider;
  /** The harness of new sessions. Default `omp`. */
  harness?: string;
  /** The model of new sessions (`<provider>/<model>`). Default: Sand's default for the owner. */
  model?: string;
  /** The cloud backend of Sand. Default `cloud`. */
  backend?: string;
  fetch?: typeof fetch;
  /** The time of one call, except the long poll. Default 30 s. */
  timeoutMs?: number;
}

interface SandSessionAnswer {
  session: { id: string; currentSandboxId?: string | null };
  sandbox?: { sandboxId?: string };
}

interface SandSnapshot {
  session: { status: string; lastSeq: number; parked?: { at: string; promptId: string } | null };
  queue?: { id: string; author: string; content: string; status: string; createdAt: string }[];
  failure?: { promptId: string; error?: string } | null;
  lastSeq?: number;
}

/** The most items of one page of `GET /v1/sessions/<id>/items` (Sand's maximum). */
export const SAND_ITEMS_PAGE = 2000;
/** The most pages of one transcript read. */
const SAND_ITEMS_PAGES = 10;
const sortItems = (byId: Map<string, SandStoredItem>) => [...byId.values()].sort((a, b) => a.lastSeq - b.lastSeq);

/** The HTTP client of Sand's host contract (sand `docs/agent-host.md`, sections 11 and 15). */
export class HttpSandClient implements SandClient {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: HttpSandOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetcher = options.fetch ?? fetch;
  }

  private async call<T>(
    method: string,
    path: string,
    who: SandOwner & { actor?: string; actorName?: string | null },
    body?: unknown,
    extra: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${await this.options.token()}`,
      accept: "application/json",
    };
    // One owner header: the person (R-7, the person path) or the agent (the agent path).
    if (who.onBehalfOf) headers["x-sand-on-behalf-of"] = who.onBehalfOf;
    else headers["x-sand-owner"] = `agent:${who.identity}`;
    if (who.via && who.via.length > 0) headers["x-via"] = who.via.join(",");
    if (who.actor) headers["x-sand-actor"] = who.actor;
    // A header value is ASCII: send the name URI-encoded when it is not.
    if (who.actor && who.actorName) {
      const name = who.actorName.slice(0, 200);
      headers["x-sand-actor-name"] = /^[\x20-\x7e]*$/.test(name) ? name : encodeURIComponent(name).slice(0, 200);
    }
    if (body !== undefined) headers["content-type"] = "application/json";
    const timeout = AbortSignal.timeout(extra.timeoutMs ?? this.options.timeoutMs ?? 30_000);
    const signal = extra.signal ? AbortSignal.any([timeout, extra.signal]) : timeout;
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
    } catch (cause) {
      throw new SandError(503, `cannot reach Sand: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const error = (data as { error?: { message?: string; code?: string } } | null)?.error;
      throw new SandError(response.status, error?.message ?? (text.slice(0, 300) || response.statusText), error?.code ?? null);
    }
    return data as T;
  }

  private sessionPath(sessionId: string, rest = "") {
    return `/v1/sessions/${encodeURIComponent(sessionId)}${rest}`;
  }

  async supportsFeature(feature: string): Promise<boolean> {
    let response: Response;
    let text: string;
    try {
      response = await this.fetcher(`${this.baseUrl}/v1/version`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      });
      text = await response.text();
    } catch (cause) {
      throw new SandError(503, `cannot reach Sand: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const error = (data as { error?: { message?: string; code?: string } } | null)?.error;
      throw new SandError(response.status, error?.message ?? (text.slice(0, 300) || response.statusText), error?.code ?? null);
    }
    const features = (data as { features?: unknown } | null)?.features;
    return Array.isArray(features) && features.includes(feature);
  }

  async createSession(input: CreateSessionInput): Promise<SandSessionRef> {
    const answer = await this.call<SandSessionAnswer>("POST", "/v1/sessions", input, {
      harness: this.options.harness ?? "omp",
      backend: this.options.backend ?? "cloud",
      sandbox: { new: {} },
      title: input.title.slice(0, 200),
      labels: input.labels,
      clientRequestId: input.clientRequestId,
      ...(input.model ?? this.options.model ? { model: input.model ?? this.options.model } : {}),
      ...(input.limits ? { limits: input.limits } : {}),
      ...(input.instructions ? { instructions: input.instructions } : {}),
      ...(input.mcp && Object.keys(input.mcp.servers).length ? { mcp: input.mcp } : {}),
      ...(input.policy ? { policy: input.policy } : {}),
      ...(input.questions ? { questions: input.questions } : {}),
    });
    if (!answer?.session?.id) throw new SandError(502, "Sand gave no session ID");
    return { sessionId: answer.session.id, sandboxId: answer.session.currentSandboxId ?? answer.sandbox?.sandboxId ?? "" };
  }

  async sendPrompt(input: SendPromptInput): Promise<{ promptId: string }> {
    const answer = await this.call<{ prompt: { id: string } }>("POST", this.sessionPath(input.sessionId, "/prompts"), input, {
      clientRequestId: input.clientRequestId,
      content: input.content,
    });
    if (!answer?.prompt?.id) throw new SandError(502, "Sand gave no prompt ID");
    return { promptId: answer.prompt.id };
  }

  async transcript(input: ReadInput & { after: number }): Promise<SandTranscript> {
    const [snapshot, page] = await Promise.all([this.call<SandSnapshot>("GET", this.sessionPath(input.sessionId), input), this.items(input)]);
    const items = page.items;
    const open = (snapshot.queue ?? [])
      .filter((prompt) => prompt.status === "queued" || prompt.status === "processing")
      .map((prompt) => ({ id: prompt.id, author: prompt.author, content: prompt.content, status: prompt.status as SandOpenPrompt["status"], createdAt: prompt.createdAt }));
    // Not all items read (a very long session): the cursor stays where the read is complete, so the next read gets the rest.
    const lastSeq = page.complete === null ? Math.max(snapshot.lastSeq ?? snapshot.session.lastSeq ?? 0, ...items.map((entry) => entry.lastSeq)) : page.complete;
    return {
      items,
      open,
      failedPromptId: snapshot.failure?.promptId ?? null,
      failureError: snapshot.failure?.error ?? null,
      sessionStatus: snapshot.session.status,
      ...(snapshot.session.parked ? { parked: true } : {}),
      lastSeq,
    };
  }

  /**
   * The items that changed after `after`, all pages. Sand gives the items with `lastSeq` > after in the order of
   * `firstSeq`, at most `limit` (sand `items`, src/control/sessions/store.ts). A full page goes on after its highest
   * `firstSeq`: each item after it is new, and an item of the page that changed again comes again (the later copy wins).
   * `complete` is null when every page was read, else the seq up to which the read is complete.
   */
  private async items(input: ReadInput & { after: number }): Promise<{ items: SandStoredItem[]; complete: number | null }> {
    const byId = new Map<string, SandStoredItem>();
    let after = input.after;
    for (let page = 0; ; page++) {
      const answer = await this.call<{ items: SandStoredItem[] }>("GET", this.sessionPath(input.sessionId, `/items?after=${after}&limit=${SAND_ITEMS_PAGE}`), input);
      const entries = answer?.items ?? [];
      // Filter here too: a Sand without `after` gives the last items.
      for (const entry of entries) if (entry.lastSeq > input.after) byId.set(entry.item.id, entry);
      const top = Math.max(after, ...entries.map((entry) => entry.firstSeq));
      if (entries.length < SAND_ITEMS_PAGE) break;
      // No progress (a page of items that all changed again), or too many pages: the rest comes with the next read.
      if (top <= after || page + 1 >= SAND_ITEMS_PAGES) return { items: sortItems(byId), complete: top };
      after = top;
    }
    return { items: sortItems(byId), complete: null };
  }

  async waitPrompt(input: ReadInput & { promptId: string; timeoutSeconds: number; untilInput?: boolean; signal?: AbortSignal }): Promise<{ status: PromptWaitStatus }> {
    const seconds = Math.max(0, Math.min(25, Math.floor(input.timeoutSeconds)));
    const answer = await this.call<{ status: PromptWaitStatus }>(
      "GET",
      this.sessionPath(input.sessionId, `/prompts/${encodeURIComponent(input.promptId)}/wait?timeout=${seconds}${input.untilInput ? "&until=input" : ""}`),
      input,
      undefined,
      { timeoutMs: (seconds + 10) * 1000, signal: input.signal },
    );
    return { status: answer.status };
  }

  async requests(input: ReadInput & { status?: "open" }): Promise<SandRequest[]> {
    const answer = await this.call<{ requests?: SandRequest[] }>("GET", this.sessionPath(input.sessionId, `/requests${input.status ? `?status=${input.status}` : ""}`), input);
    return answer?.requests ?? [];
  }

  async answerRequest(input: AnswerRequestInput): Promise<{ delivered: boolean; parked: boolean }> {
    const answer = await this.call<{ delivered?: boolean; parked?: boolean }>("POST", this.sessionPath(input.sessionId, `/requests/${encodeURIComponent(input.requestId)}`), input, {
      clientRequestId: input.clientRequestId,
      resolution: input.resolution,
    });
    return { delivered: answer?.delivered === true, parked: answer?.parked === true };
  }

  async interrupt(input: InterruptInput): Promise<{ interrupted: true }> {
    // Sand answers { commandId } when the harness gets the interrupt, or { interrupted: true, reason: "bridge_lost" }.
    await this.call<unknown>("POST", this.sessionPath(input.sessionId, "/interrupt"), input, { clientRequestId: input.clientRequestId });
    return { interrupted: true };
  }

  async cancelPrompt(input: ReadInput & { promptId: string; actor: string }): Promise<void> {
    await this.call<unknown>("DELETE", this.sessionPath(input.sessionId, `/prompts/${encodeURIComponent(input.promptId)}`), input);
  }

  async archiveSession(input: ReadInput & { actor: string }): Promise<void> {
    await this.call<unknown>("PATCH", this.sessionPath(input.sessionId), input, { archived: true });
  }

  async deleteSandbox(input: SandOwner & { sandboxId: string; actor: string }): Promise<void> {
    await this.call<unknown>("DELETE", `/v1/sandboxes/${encodeURIComponent(input.sandboxId)}`, input);
  }

  /** Phase 1: Sand's host contract has no event list; the transcript items stand in for it. */
  async events(input: ReadInput & { after: number }) {
    const transcript = await this.transcript(input);
    return {
      events: transcript.items.map((entry) => ({ seq: entry.lastSeq, type: "item.upsert", data: { item: entry.item, promptId: entry.promptId } })),
      cursor: transcript.lastSeq,
    };
  }
}
