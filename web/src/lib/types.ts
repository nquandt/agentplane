// The records of the chat API (docs/api.md). Change docs/api.md first when they change.

export type Principal = string; // "user:<object ID>" or "agent:<agent id>"

export interface Person {
  principal: Principal;
  name: string | null;
}

export type ConversationStatus = "idle" | "working" | "failed";

export interface Conversation {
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
  status: ConversationStatus;
}

export type MessageAuthor =
  | { kind: "person"; principal: Principal; name: string | null }
  | { kind: "agent"; agentId: string; displayName: string };

export interface Message {
  id: string;
  seq: number;
  at: string;
  author: MessageAuthor;
  text: string;
  status?: "sending" | "working" | "done" | "failed" | "stopped";
  /** The Sand prompt of the turn: a person's message is `u_<turn>`. */
  turn?: string;
}

/** The state of the agent's turn (docs/api.md, `Turn`). `input`: the agent waits for the answer to its question. */
export interface Turn {
  phase: "idle" | "starting" | "working" | "input" | "failed" | "stopped";
  promptId: string | null;
  error: string | null;
  stoppedBy: Principal | null;
  /** `input`: the agent's sandbox is stopped while it waits; the answer starts it again. */
  parked?: true;
}

/** An open question of the agent (docs/api.md, `Question`). */
export interface Question {
  id: string;
  turn: string | null;
  kind: "question" | "choice";
  title: string;
  options: string[];
  allowOther: boolean;
  questions: { id: string; header?: string; text: string; options: string[]; multiSelect: boolean; defaults?: string[]; optional?: boolean }[];
  form: {
    fields: {
      name: string;
      label: string;
      kind: "choice" | "text";
      multi: boolean;
      required: boolean;
      options?: { value: string; label: string }[];
      other: boolean;
      multiline: boolean;
      defaults: string[];
    }[];
  } | null;
  createdAt: string;
}

/** The agent's work in a turn (docs/api.md, `Activity`): a tool call, a sub-agent, a background job or a notice. */
export interface Activity {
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

/** `GET /v1/agents` (phase 0): the public view of an agent that the caller may invoke. */
export interface AgentSummary {
  id: string;
  displayName: string;
  description: string;
  team: string;
  visibility?: "private" | "team";
  /** `kind: "run"`: a run persona (the run API), not for a chat. */
  personas?: { id: string; description: string; kind?: "conversation" | "run"; default?: boolean }[];
}

/** The personas of a chat: not the run personas. */
export function chatPersonas(agent: AgentSummary | undefined): { id: string; description: string }[] {
  return (agent?.personas ?? []).filter((persona) => persona.kind !== "run");
}

/** `GET /v1/directory` (phase 0). */
export interface DirectoryEntry {
  id: string;
  displayName: string;
  description: string;
  team: string;
  canInvoke: boolean;
}

/** `GET /v1/agents/{id}/access` (phase 0). */
export type Decision = { allow: true } | { allow: false; reason: string; message: string };
export interface AgentAccess {
  agent: string;
  principal: Principal;
  invoke: Decision;
  maintain: Decision;
}

/** `GET /v1/agents/{id}`: the page of an agent. */
export interface PrincipalList {
  people: Person[];
  groups: { id: string; member: boolean }[];
}
export interface AgentDetail {
  id: string;
  displayName: string;
  description: string;
  team: string;
  visibility: "private" | "team";
  sponsors: Person[];
  maintainers: PrincipalList;
  invoke: PrincipalList;
  personas: { id: string; description: string; default: boolean; instructions: string | null }[];
  /** The run personas (docs/runs.md). Not there: a server before the test form. */
  runPersonas?: { id: string; description: string; default: boolean }[];
  instructions: string | null;
  grants: { upstream: string; maxTier: "read" | "write" | "destructive"; note: string | null; tools: string }[];
  mcp: { servers: Record<string, { gateway: string; tools: string[] }> } | null;
  environments: { name: string; current: boolean; pools: { id: string; description: string | null }[] }[];
}
export interface AgentDetailAnswer {
  agent: AgentDetail;
  access: { invoke: Decision; maintain: Decision; readInstructions: boolean };
}

export interface Me {
  principal: Principal;
  name: string | null;
  groups: string[];
  roles: string[];
}

export interface Room {
  team: string;
  agents: AgentSummary[];
}

export interface DevPerson {
  principal: Principal;
  name: string;
  groups: string[];
  roles: string[];
}

export interface AppConfig {
  auth: "entra" | "dev";
  tenantId?: string;
  clientId?: string;
  scope?: string;
  devPeople?: DevPerson[];
}

/** `GET /v1/agents/{id}/personas/{persona}` of a run persona (docs/runs.md). */
export interface RunPersonaDetail {
  agent: string;
  id: string;
  kind: "run";
  description: string;
  default: boolean;
  inputSchema: Record<string, unknown> | null;
  outputSchema: Record<string, unknown> | null;
  limits: { timeoutSeconds: number; maxTurns?: number; hints?: number };
  model: string | null;
}

export type RunStatus = "queued" | "running" | "resuming" | "succeeded" | "failed" | "cancelled" | "timed_out";

/** A run as the run API gives it (docs/runs.md, "The run"). Only the fields that the web app shows. */
export interface RunView {
  id: string;
  agent: string;
  persona: string;
  status: RunStatus;
  identity: { mode: "service" } | { mode: "on-behalf-of"; subject: string };
  input: unknown;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  deadlineAt: string;
  resumes: number;
  outputs: Record<string, unknown>;
  missing: string[];
  invalid: { field: string; problems: string[] }[];
  result: { output: unknown; text?: string } | null;
  error: { code: string; message: string; retryable: boolean } | null;
  /** The Sand session of the run; `url` when the deployment knows Sand's web app. */
  session?: { id: string; url: string | null } | null;
  /** Route `owner`: the agent's open questions while the run waits for its person (docs/runs.md, "Questions"). */
  questions?: { route: "owner"; waiting: { since: string; questions: Question[] } | null };
  /** Token use, when the server gives it (this version does not). */
  usage?: Record<string, number>;
}

/** An error of the run API (RFC 9457 problem+json). */
export interface RunProblemBody {
  status: number;
  code: string;
  title?: string;
  detail?: string;
  errors?: string[];
}
