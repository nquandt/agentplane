// A small typed client of the chat API (docs/api.md).
import { authHeaders, signInAgain } from "./auth.ts";
import { sendWithSignIn } from "./silent-token.ts";
import type {
  Activity,
  AgentAccess,
  Turn,
  AgentDetailAnswer,
  AgentSummary,
  Conversation,
  DirectoryEntry,
  Me,
  Message,
  Person,
  Principal,
  Question,
  Room,
  RunPersonaDetail,
  RunProblemBody,
  RunView,
} from "./types.ts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const answer = await sendWithSignIn(async (newToken) => {
    const headers: Record<string, string> = { accept: "application/json", ...(await authHeaders(newToken)) };
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
  }, signInAgain);
  const data = (await answer.json().catch(() => null)) as unknown;
  if (!answer.ok) {
    const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(answer.status, err?.code ?? "http_error", err?.message ?? `${method} ${path} answered ${answer.status}`);
  }
  return data as T;
}

/** An error of the run API: problem+json, with the field problems. */
export class RunProblem extends ApiError {
  constructor(readonly problem: RunProblemBody) {
    super(problem.status, problem.code, problem.detail || problem.title || `the run API answered ${problem.status}`);
    this.name = "RunProblem";
  }
}

/** A call of the run API (docs/runs.md): its errors are problem+json. */
async function runCall<T>(method: string, path: string, body?: unknown, extra: { key?: string; signal?: AbortSignal } = {}): Promise<T> {
  const answer = await sendWithSignIn(async (newToken) => {
    const headers: Record<string, string> = { accept: "application/json", ...(await authHeaders(newToken)) };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (extra.key) headers["idempotency-key"] = extra.key;
    return fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: extra.signal });
  }, signInAgain);
  const data = (await answer.json().catch(() => null)) as Partial<RunProblemBody> & { error?: { code?: string; message?: string } } | null;
  if (!answer.ok) {
    // A refusal before the run API (for example a sign-in error of the conversation API) has the other format.
    const code = data?.code ?? data?.error?.code ?? "http_error";
    const detail = data?.detail ?? data?.error?.message ?? `${method} ${path} answered ${answer.status}`;
    throw new RunProblem({ status: answer.status, code, title: data?.title, detail, errors: data?.errors });
  }
  return data as T;
}

const enc = encodeURIComponent;

export function newRequestId(): string {
  return crypto.randomUUID();
}

export interface MessagesPage {
  messages: Message[];
  /** The agent's work after the cursor; an entry comes again (same ID) when it changes. */
  activity?: Activity[];
  /** The state of the agent's turn: starting, working, failed (with Sand's error), stopped. */
  turn?: Turn;
  /** The agent's open questions (all of them, not only the new ones). */
  questions?: Question[];
  cursor: number;
  conversation: Conversation;
}

export const api = {
  me: () => call<Me>("GET", "/v1/me"),
  people: (q = "") => call<{ people: Person[] }>("GET", `/v1/people${q ? `?q=${enc(q)}` : ""}`).then((r) => r.people),
  agents: () => call<{ agents: AgentSummary[] }>("GET", "/v1/agents").then((r) => r.agents),
  directory: () => call<{ agents: DirectoryEntry[] }>("GET", "/v1/directory").then((r) => r.agents),
  agent: (agentId: string) => call<AgentDetailAnswer>("GET", `/v1/agents/${enc(agentId)}`),
  runPersona: (agentId: string, persona: string) => call<RunPersonaDetail>("GET", `/v1/agents/${enc(agentId)}/personas/${enc(persona)}`),
  startRun: (body: Record<string, unknown>, key: string) => runCall<RunView>("POST", "/v1/runs", body, { key }),
  /** The run; `wait` > 0: a long poll until it changes or the time ends (at most 25 s). */
  run: (id: string, wait: number, signal?: AbortSignal) => runCall<RunView>("GET", `/v1/runs/${enc(id)}${wait > 0 ? `?wait=${wait}` : ""}`, undefined, { signal }),
  cancelRun: (id: string) => runCall<RunView>("POST", `/v1/runs/${enc(id)}/cancel`),
  /** Answer an open question of a run (route `owner`): the answer is the run's new state. */
  answerRun: (id: string, questionId: string, body: { clientRequestId: string; values?: string[][]; fields?: Record<string, string | string[]> }) =>
    runCall<RunView>("POST", `/v1/runs/${enc(id)}/questions/${enc(questionId)}`, body),
  access: (agentId: string) => call<AgentAccess>("GET", `/v1/agents/${enc(agentId)}/access`),

  chats: () => call<{ chats: Conversation[] }>("GET", "/v1/chats").then((r) => r.chats),
  createChat: (input: { agentId: string; content: string; clientRequestId: string; members?: Principal[]; persona?: string; title?: string }) =>
    call<{ conversation: Conversation; created: boolean }>("POST", "/v1/chats", input),
  addMember: (id: string, principal: Principal) =>
    call<{ conversation: Conversation }>("POST", `/v1/chats/${enc(id)}/members`, { principal }).then((r) => r.conversation),
  removeMember: (id: string, principal: Principal) =>
    call<{ conversation: Conversation }>("DELETE", `/v1/chats/${enc(id)}/members/${enc(principal)}`).then((r) => r.conversation),

  rooms: () => call<{ rooms: Room[] }>("GET", "/v1/rooms").then((r) => r.rooms),
  threads: (team: string) => call<{ threads: Conversation[] }>("GET", `/v1/rooms/${enc(team)}/threads`).then((r) => r.threads),
  createThread: (team: string, input: { agentId: string; content: string; clientRequestId: string; persona?: string; title?: string }) =>
    call<{ conversation: Conversation; created: boolean }>("POST", `/v1/rooms/${enc(team)}/threads`, input),

  conversation: (id: string) => call<{ conversation: Conversation }>("GET", `/v1/conversations/${enc(id)}`).then((r) => r.conversation),
  messages: (id: string, after: number, wait: number, signal?: AbortSignal) =>
    call<MessagesPage>("GET", `/v1/conversations/${enc(id)}/messages?after=${after}&wait=${wait}`, undefined, signal),
  send: (id: string, content: string, clientRequestId: string) =>
    call<{ message: Message; created: boolean }>("POST", `/v1/conversations/${enc(id)}/messages`, { content, clientRequestId }),
  answer: (id: string, questionId: string, body: { clientRequestId: string; values?: string[][]; fields?: Record<string, string | string[]> }) =>
    call<{ answered: string; delivered: boolean; parked: boolean }>("POST", `/v1/conversations/${enc(id)}/questions/${enc(questionId)}`, body),
  interrupt: (id: string, clientRequestId: string) =>
    call<{ interrupted: true; promptId: string }>("POST", `/v1/conversations/${enc(id)}/interrupt`, { clientRequestId }),
};
