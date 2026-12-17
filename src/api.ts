/**
 * The HTTP API. The contract is docs/api.md (the chat API, Teams semantics).
 *
 * No sign-in:
 * - `GET /healthz`, `GET /config.json` (how the web app signs in), `GET /v1/version`
 *
 * Phase 0 (read):
 * - `GET /v1/me`, `GET /v1/people?q=`
 * - `GET /v1/agents`, `/v1/agents/{id}`, `/v1/agents/{id}/access`, `/v1/directory`
 *
 * Chats, rooms and threads (on Sand through `SandClient`):
 * - `GET|POST /v1/chats`, `POST /v1/chats/{id}/members`, `DELETE /v1/chats/{id}/members/{principal}`
 * - `GET /v1/rooms`, `GET|POST /v1/rooms/{team}/threads`
 * - `GET /v1/conversations[?agent=]`, `GET /v1/conversations/{id}`
 * - `GET|POST /v1/conversations/{id}/messages` (`?after=&wait=`: a long poll of at most 25 s)
 * - `GET /v1/conversations/{id}/questions`, `POST /v1/conversations/{id}/questions/{question}`: the agent's open
 *   questions (Sand E6, route `parent`) and the answer of a person who may write
 * - Phase 1: `POST /v1/agents/{id}/conversations`, `POST /v1/conversations/{id}/inputs`, `GET .../events`
 *
 * Typed runs (docs/runs.md; problem+json errors), for people and services (`AgentPlane.Invoke`):
 * - `POST /v1/runs`, `GET /v1/runs/{id}` (`?wait=` at most 25 s), `POST /v1/runs/{id}/cancel`,
 *   `GET /v1/runs/{id}/artifacts/{name}`, `GET /v1/agents/{id}/personas/{persona}`, `GET /v1/openapi.json` (sign-in optional)
 *
 * Orchestra's service identity (`AGENTPLANE_ORCHESTRA_APP_ID`), app-only with `AgentPlane.Invoke`:
 * - `GET /v1/services/orchestra/projects/{key}/agents`: the agents whose registry names the project
 *
 * Other GET paths: the web app (`web.ts`), when it is configured.
 *
 * In a thread, the agent answers only a message that mentions it (src/mention.ts); the other messages are stored here
 * and go to the agent with the next mention. In a chat, every message goes to the agent.
 *
 * A retry with the same `clientRequestId` gets the first result. An error is `{ "error": { "code", "message" } }`.
 */
import { createRunsApi, FEATURES as RUN_FEATURES, loadedRun, problem, runPersonaDetail, runPersonaViews, runSession } from "./runs/api.ts";
import { handleRunTools } from "./runs/tools.ts";
import { Webhooks, type WebhookCaller, type WebhookTokenSource } from "./runs/webhooks.ts";
import { RunEngine, type SandboxCleanupMode } from "./runs/engine.ts";
import { openApiDocument, type OpenApiPersona } from "./runs/openapi.ts";
import type { RunStore } from "./runs/store.ts";
import { z } from "zod";
import { canInvoke, canMaintain, canRead, canWrite, type Decision } from "./access.ts";
import { AUDITOR_ROLE, AuthError, INVOKE_ROLE, parsePrincipal, type Authenticator, type Caller } from "./auth.ts";
import { toActivity } from "./activity.ts";
import { conversationStatus, threadMessageView, toMessages, turnState, type Message } from "./messages.ts";
import { mentionsAgent, threadPrompt, type ContextMessage } from "./mention.ts";
import type { Registry } from "./registry/load.ts";
import { effectivePersona, instructionsKey, mcpServers, threadInstructions, toolPattern } from "./registry/instructions.ts";
import { ProjectKey, type AgentDefinition, type Principals } from "./registry/schema.ts";
import { SandError, userItemId, type SandClient, type SandRequest, type SandTranscript } from "./sand.ts";
import type { Conversation, ConversationKind, ConversationStore, ThreadMessage } from "./store.ts";
import { securityHeaders } from "./web.ts";
import { AnswerBody, questionView, type QuestionView } from "./questions.ts";
import { UnavailableError } from "@agentplane/handoff";

export interface DevPerson {
  principal: string;
  name: string;
  groups: string[];
  roles: string[];
}

/** The version of the chat API (docs/api.md). A breaking change of the API increments it. */
export const API_VERSION = 1;
/** What this version needs from the other products (README, "Compatibility"). */
export const REQUIRES = { sand: { version: ">=0.23.0", api: 1, questions: ">=0.33.0" } } as const;

/** `GET /config.json`: how the web app signs in. */
export type ClientConfig =
  | { auth: "dev"; devPeople: DevPerson[] }
  | { auth: "entra"; tenantId: string; clientId: string; scope: string };

export interface ApiOptions {
  registry: () => Registry;
  authenticate: Authenticator;
  /** Not there: `/config.json` answers 404. */
  config?: ClientConfig;
  /** The version of this deployment, for `GET /v1/version` (the image tag, or `package.json`). */
  version?: string;
  /** The conversations. Not there: the conversation paths answer 503. */
  conversations?: {
    store: ConversationStore;
    sand: SandClient;
    /** The environment of the definitions that this deployment uses, for example "dev". */
    environment: string;
    /** The MCP gateway of Sand whose tools a session gets for the agent's grants. Default "default". */
    gateway?: string;
  };
  /**
   * Typed runs (docs/runs.md). They need `conversations` (its Sand, environment and gateway). Not there: the run
   * paths answer 503.
   */
  runs?: {
    store: RunStore;
    /** The clock of the deadlines (tests inject one). */
    now?: () => Date;
    /** Send `limits` to Sand (S5, `AGENTPLANE_SAND_SESSION_LIMITS=1`). */
    sessionLimits?: boolean;
    newId?: () => string;
    /**
     * The output tools (docs/runs.md, "Output tools"): `gateway` is the name that a session's `mcp.servers` gives
     * for them: the service name of Agent Plane's agent-host entry in Sand's `SAND_SERVICES`, whose relay has
     * `mcp: true` (R-12). `caller` is the principal that Sand calls as (`service:<app ID of Sand's managed
     * identity>`). Not set: the agent gives its output as its last message.
     */
    tools?: { gateway: string; caller: string };
    /**
     * Webhooks (docs/runs.md, "Webhooks"): the registered callback hosts, audience and secret of each caller, and the
     * token source (Agent Plane's managed identity) of each try.
     */
    webhooks?: {
      callers: ReadonlyMap<string, WebhookCaller>;
      token: WebhookTokenSource;
      fetch?: (url: string, init: RequestInit) => Promise<Response>;
      log?: (line: string) => void;
    };
    /** No Sand activity for this long: stop the turn and resume (default 300). */
    inactivitySeconds?: number;
    /** Days a run is kept after its end (`expiresAt`), at least 7. */
    retentionDays?: number;
    /** Sand's web app, for the link to a run's session (`AGENTPLANE_SAND_WEB_URL`). Not set: the view gives no URL. */
    sandWebUrl?: string;
    /** At a run's end: delete its Sand sandbox (default), or keep it (`AGENTPLANE_RUN_SANDBOX_CLEANUP=keep`). */
    sandboxCleanup?: SandboxCleanupMode;
    /** Where a failed sandbox delete is logged (default `console.error`; tests inject one). */
    log?: (line: string) => void;
  };
  /**
   * Orchestra (Orchestra docs/design/project-agents.md §7): the app ID of its service identity, the only caller of
   * `GET /v1/services/orchestra/...` (`AGENTPLANE_ORCHESTRA_APP_ID`). Not set: those paths answer 404.
   */
  orchestra?: { appId: string };
  /** The web app, for the GET paths that are not API paths. */
  web?: (request: Request) => Promise<Response>;
  /** A person's authenticated request (wake.ts). Not for agents, unauthenticated paths or refused sign-ins. */
  onActivity?: (caller: Caller) => void;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function json(body: unknown, status = 200): Response {
  const headers = new Headers({ "cache-control": "no-store" });
  securityHeaders(headers, false);
  return Response.json(body, { status, headers });
}

function error(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

function refuse(decision: Decision): never {
  if (decision.allow) throw new Error("refuse() of an allowed decision");
  throw new HttpError(decision.reason === "unknown_agent" ? 404 : 403, decision.reason, decision.message);
}

/** The longest long poll, in seconds. Under the idle time of the server (40 s, main.ts). */
export const MAX_WAIT_SECONDS = 25;

const RequestId = z.string().min(1).max(200);
const Content = z.string().min(1).max(100_000);
const Title = z.string().min(1).max(200);
const LegacyCreateBody = z
  .object({
    input: Content,
    clientRequestId: RequestId,
    persona: z.string().optional(),
    visibility: z.enum(["team", "private"]).optional(),
    title: Title.optional(),
  })
  .strict();
const ChatBody = z
  .object({
    agentId: z.string().min(1),
    content: Content,
    clientRequestId: RequestId,
    members: z.array(z.string()).max(50).optional(),
    persona: z.string().optional(),
    title: Title.optional(),
  })
  .strict();
const ThreadBody = z
  .object({ agentId: z.string().min(1), content: Content, clientRequestId: RequestId, persona: z.string().optional(), title: Title.optional() })
  .strict();
const MessageBody = z.object({ content: Content, clientRequestId: RequestId }).strict();
const MemberBody = z.object({ principal: z.string() }).strict();
const InterruptBody = z.object({ clientRequestId: RequestId.optional() }).strict();
async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  let data: unknown;
  try {
    data = await request.json();
  } catch {
    throw new HttpError(400, "invalid", "the body must be JSON");
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new HttpError(400, "invalid", parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "));
  }
  return parsed.data;
}

/** What an invoker may see: no identities, no access lists. */
function publicView(agent: AgentDefinition) {
  const runs = agent.runPersonas.length > 0;
  const first = agent.runPersonas[0];
  return {
    id: agent.id,
    displayName: agent.displayName,
    description: agent.description,
    team: agent.team,
    visibility: agent.visibility,
    // `kind`: a conversation persona (the chat) or a run persona (the run API, docs/runs.md).
    personas: [
      ...agent.personas.map((persona) => ({ id: persona.id, kind: "conversation" as const, description: persona.description })),
      ...runPersonaViews(agent),
    ],
    ...(runs
      ? {
          features: [...RUN_FEATURES],
          limits: first!.limits,
          ...(first!.model ? { defaultModel: { provider: first!.model.split("/")[0]!, name: first!.model.split("/").slice(1).join("/") } } : {}),
        }
      : {}),
  };
}

/**
 * `GET /v1/agents/{id}`: the page of an agent (docs/api.md, "AgentDetail"). The same callers as the directory see it:
 * every signed-in caller. No identity (Entra agent ID, Sand identity, GitHub App, Teams bot), no elevation. The text
 * of the session instructions only for a caller who may invoke or maintain the agent, or an auditor.
 */
function agentDetail(registry: Registry, agent: AgentDefinition, caller: Caller, options: { environment?: string; gateway: string; names: Map<string, string | null> }) {
  const invoke = canInvoke(registry, agent.id, caller);
  const maintain = canMaintain(registry, agent.id, caller);
  const readInstructions = invoke.allow || maintain.allow || caller.roles.includes(AUDITOR_ROLE);
  const users = (ids: string[]) => ids.map((id) => `user:${id}`);
  const { names } = options;
  const people = (ids: string[]) => users(ids).map((principal) => ({ principal, name: names.get(principal) ?? null }));
  const principals = (list: Principals) => ({
    people: people(list.users),
    groups: list.groups.map((id) => ({ id, member: caller.groups.includes(id) })),
  });
  const instructions = (personaId?: string) => (readInstructions ? (registry.instructions.get(instructionsKey(agent.id, personaId)) ?? null) : null);
  const servers = mcpServers(agent, options.gateway);
  return {
    agent: {
      id: agent.id,
      displayName: agent.displayName,
      description: agent.description,
      team: agent.team,
      visibility: agent.visibility,
      sponsors: people(agent.sponsors),
      maintainers: principals(agent.maintainers),
      invoke: principals(agent.invoke),
      personas: agent.personas.map((persona, index) => ({
        id: persona.id,
        description: persona.description,
        default: index === 0,
        instructions: instructions(persona.id),
      })),
      // An agent with no persona: the instructions of its sessions.
      instructions: agent.personas.length === 0 ? instructions() : null,
      // The run personas (docs/runs.md): the web app's test form reads each one's schemas from
      // `GET /v1/agents/{id}/personas/{persona}`.
      runPersonas: runPersonaViews(agent).map(({ id, description }, index) => ({ id, description, default: index === 0 })),
      grants: agent.grants.map((grant) => ({ upstream: grant.upstream, maxTier: grant.maxTier, note: grant.note ?? null, tools: toolPattern(grant.upstream) })),
      mcp: servers ? { servers } : null,
      environments: Object.entries(agent.environments).map(([name, environment]) => ({
        name,
        current: name === options.environment,
        pools: environment.pools.map((id) => ({ id, description: registry.pools.get(id)?.description ?? null })),
      })),
    },
    access: { invoke: decisionView(invoke), maintain: decisionView(maintain), readInstructions },
  };
}

/** The capabilities of this deployment, in `GET /v1/version`. Another product checks one before it uses it. */
export const FEATURES = ["orchestra.projects"] as const;

/**
 * `GET /v1/services/orchestra/projects/{key}/agents` (Orchestra docs/design/project-agents.md §7): the agents whose
 * registry names the project, with the instructions of the lead and worker personas and the agent's MCP servers.
 * No identities, no environments, no Switchboard profiles, no access lists.
 */
function orchestraProjectAgents(registry: Registry, key: string, gateway: string) {
  const items = [];
  for (const agent of registry.agents.values()) {
    const link = agent.orchestra?.projects.find((entry) => entry.project === key);
    if (!link) continue;
    const persona = (id: string | undefined) => (id === undefined ? null : { id, instructions: registry.instructions.get(instructionsKey(agent.id, id)) ?? null });
    const servers = mcpServers(agent, gateway);
    items.push({
      id: agent.id,
      displayName: agent.displayName,
      description: agent.description,
      team: agent.team,
      lead: persona(link.lead),
      worker: persona(link.worker),
      // An agent with no persona: the instructions of its sessions.
      instructions: agent.personas.length === 0 ? (registry.instructions.get(instructionsKey(agent.id)) ?? null) : null,
      mcp: servers ? { servers } : null,
    });
  }
  return { items };
}

/**
 * The run personas of the OpenAPI document (A5): those of the agents that the caller may invoke (as `GET /v1/agents`),
 * with the schemas of the registry of now. A persona whose schemas did not load is not shown.
 */
function openApiPersonas(registry: Registry, caller: Caller): OpenApiPersona[] {
  const personas: OpenApiPersona[] = [];
  for (const agent of registry.agents.values()) {
    if (!canInvoke(registry, agent.id, caller).allow) continue;
    agent.runPersonas.forEach((persona, index) => {
      const loaded = registry.runs.get(instructionsKey(agent.id, persona.id));
      if (!loaded) return;
      personas.push({ agent: agent.id, persona: persona.id, description: persona.description, default: index === 0, input: loaded.input, output: loaded.output });
    });
  }
  return personas;
}

function decisionView(decision: Decision) {
  return decision.allow ? { allow: true } : { allow: false, reason: decision.reason, message: decision.message };
}

/** Sand's request ID: unique for each caller, so that two callers never share a receipt. Sand needs 8 to 128 characters. */
async function sandRequestId(scope: string, clientRequestId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${scope}\n${clientRequestId}`));
  return `ap-${Buffer.from(digest).toString("hex").slice(0, 32)}`;
}

/** A time in a prompt: `2026-12-05 14:03 UTC`. */
const promptTime = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

function sandIdentity(agent: AgentDefinition, environment: string): string {
  const env = agent.environments[environment];
  if (!env) throw new HttpError(409, "no_environment", `the agent "${agent.id}" has no environment "${environment}"`);
  return env.sandIdentity ?? `${agent.id}-${environment}`;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/** The API handler, and the sweep of the active runs (main.ts calls it every few seconds). */
export type Api = ((request: Request) => Promise<Response>) & { sweepRuns: () => Promise<void>; settleRuns: () => Promise<void> };

export function createApi(options: ApiOptions): Api {
  const conversations = () => {
    if (!options.conversations) throw new HttpError(503, "unavailable", "conversations are not configured on this deployment");
    return options.conversations;
  };

  // The long polls of this process wait here for a message that this process sends.
  const waiters = new Map<string, Set<() => void>>();
  const notify = (conversationId: string) => {
    for (const wake of waiters.get(conversationId) ?? []) wake();
  };
  const onNotify = (conversationId: string, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const set = waiters.get(conversationId) ?? new Set();
      waiters.set(conversationId, set);
      const done = () => {
        set.delete(done);
        if (set.size === 0) waiters.delete(conversationId);
        signal.removeEventListener("abort", done);
        resolve();
      };
      set.add(done);
      if (signal.aborted) done();
      else signal.addEventListener("abort", done, { once: true });
    });

  // ------------------------------------------------------------------ views

  function person(principal: string, names: Map<string, string | null>) {
    return { principal, name: names.get(principal) ?? null };
  }

  /** The view of a conversation for its readers. The Sand references stay inside Agent Plane. */
  async function view(registry: Registry, conversation: Conversation) {
    return (await views(registry, [conversation]))[0]!;
  }

  /** The views of conversations: the names of all their people in one read. */
  async function views(registry: Registry, list: Conversation[]) {
    const { store } = conversations();
    const names = await store.names(list.flatMap((conversation) => [conversation.createdBy, ...conversation.members, ...conversation.actors]));
    return list.map((conversation) => viewOf(registry, conversation, names));
  }

  function viewOf(registry: Registry, conversation: Conversation, names: Map<string, string | null>) {
    return {
      id: conversation.id,
      kind: conversation.kind,
      agentId: conversation.agentId,
      team: conversation.team || registry.agents.get(conversation.agentId)?.team || "",
      persona: conversation.persona,
      visibility: conversation.kind === "chat" ? ("private" as const) : ("team" as const),
      title: conversation.title,
      environment: conversation.environment,
      createdBy: person(conversation.createdBy, names),
      createdAt: conversation.createdAt,
      lastActivityAt: conversation.lastActivityAt,
      members: conversation.kind === "chat" ? conversation.members.map((principal) => person(principal, names)) : [],
      actors: conversation.actors.map((principal) => person(principal, names)),
      status: conversation.status,
    };
  }

  /** A Caller for a principal that is not the caller, from its last sign-in. Unknown groups fail closed. */
  async function callerOf(principal: string): Promise<Caller> {
    const record = await conversations().store.person(principal);
    return {
      principal,
      name: record?.name ?? null,
      userId: principal.startsWith("user:") ? principal.slice(5) : null,
      groups: record?.groups ?? [],
      groupsOverage: record ? record.groupsOverage : true,
      roles: record?.roles ?? [],
      chain: [],
      via: "dev",
    };
  }

  /** A new member of a chat must be a person who can invoke the agent. */
  async function checkMember(registry: Registry, agentId: string, value: string): Promise<string> {
    let principal: string;
    try {
      principal = parsePrincipal(value);
    } catch (cause) {
      throw new HttpError(400, "invalid", cause instanceof Error ? cause.message : String(cause));
    }
    if (!principal.startsWith("user:")) throw new HttpError(400, "invalid", "a member of a chat is a person (user:<object ID>)");
    const decision = canInvoke(registry, agentId, await callerOf(principal));
    if (!decision.allow) {
      const why = decision.reason === "groups_overage" ? "Agent Plane does not know the groups of this person (they must sign in once)" : decision.message;
      throw new HttpError(403, "member_cannot_invoke", `${principal} cannot invoke "${agentId}": ${why}`);
    }
    return principal;
  }

  /** Read a conversation. A refusal looks like a missing record: a reader must not learn that it exists. */
  async function readable(registry: Registry, caller: Caller, id: string): Promise<{ conversation: Conversation; agent: AgentDefinition }> {
    const conversation = await conversations().store.get(id);
    if (!conversation || !canRead(registry, conversation, caller).allow) throw new HttpError(404, "not_found", "no such conversation");
    const agent = registry.agents.get(conversation.agentId);
    if (!agent) throw new HttpError(404, "not_found", "no such conversation");
    return { conversation, agent };
  }

  // ------------------------------------------------------------------ Sand

  async function transcript(conversation: Conversation, agent: AgentDefinition, caller: Caller, after: number): Promise<SandTranscript> {
    const { sand, store } = conversations();
    // A thread's cursor can be between two transcript seqs (a stored message's seq): Sand's cursor is the whole part.
    const result = await sand.transcript({ identity: sandIdentity(agent, conversation.environment), sessionId: conversation.sandSessionId, after: Math.floor(after), actor: caller.principal });
    await store.setState(conversation.id, { status: conversationStatus(result), sandLastSeq: result.lastSeq });
    return result;
  }

  /** The stored status of a working conversation can be old: ask Sand. A Sand error keeps the stored status. */
  async function refresh(registry: Registry, caller: Caller, list: Conversation[]): Promise<Conversation[]> {
    const { store } = conversations();
    const stale = list.filter((conversation) => conversation.status === "working").slice(0, 20);
    await Promise.all(
      stale.map(async (conversation) => {
        const agent = registry.agents.get(conversation.agentId);
        if (!agent) return;
        await transcript(conversation, agent, caller, conversation.sandLastSeq).catch(() => undefined);
      }),
    );
    if (!stale.length) return list;
    const fresh = new Map((await Promise.all(stale.map((conversation) => store.get(conversation.id)))).flatMap((conversation) => (conversation ? [[conversation.id, conversation] as const] : [])));
    return list.map((conversation) => fresh.get(conversation.id) ?? conversation);
  }

  async function createConversation(
    registry: Registry,
    caller: Caller,
    input: { agentId: string; kind: ConversationKind; content: string; clientRequestId: string; persona?: string; title?: string; members?: string[] },
  ): Promise<Response> {
    const { store, sand, environment } = conversations();
    const decision = canInvoke(registry, input.agentId, caller);
    if (!decision.allow) refuse(decision);
    const agent = registry.agents.get(input.agentId)!;

    const existing = await store.findCreated(caller.principal, input.clientRequestId);
    if (existing) {
      if (existing.agentId !== input.agentId || existing.kind !== input.kind) {
        throw new HttpError(409, "conflict", "this clientRequestId was used for another conversation");
      }
      return json({ conversation: await view(registry, existing), created: false });
    }

    // No persona chosen: the agent's first persona (the web app's "Default").
    const persona = effectivePersona(agent, input.persona);
    if (input.persona && !persona) throw new HttpError(400, "unknown_persona", `the agent "${input.agentId}" has no persona "${input.persona}"`);
    const agentInstructions = registry.instructions.get(instructionsKey(agent.id, persona?.id));
    const instructions = input.kind === "thread" ? threadInstructions(agentInstructions) : agentInstructions;
    const servers = mcpServers(agent, conversations().gateway || "default");
    const checked = await Promise.all((input.members ?? []).map((member) => checkMember(registry, input.agentId, member)));
    const members = [...new Set(checked)].filter((member) => member !== caller.principal);
    const identity = sandIdentity(agent, environment);
    // The default title is not the first message: the store keeps no message text (Sand's transcript has it).
    const title = input.title ?? (input.kind === "chat" ? `Chat with ${agent.displayName}` : `Thread with ${agent.displayName}`);
    const requestId = await sandRequestId(caller.principal, input.clientRequestId);

    const ref = await sand.createSession({
      identity,
      actor: caller.principal,
      actorName: caller.name,
      title,
      labels: {
        "agentplane.agent": input.agentId,
        "agentplane.kind": input.kind,
        ...(persona ? { "agentplane.persona": persona.id } : {}),
      },
      switchboardProfile: persona?.switchboardProfile,
      instructions,
      ...(servers ? { mcp: { servers } } : {}),
      // Agent Plane is the parent of the agent's questions: it shows them in the conversation and sends the answer of a
      // person who may write (`/questions`). A run sends "off".
      questions: { route: "parent" },
      clientRequestId: requestId,
    });
    let conversation: Conversation;
    try {
      conversation = await store.create({
        kind: input.kind,
        agentId: input.agentId,
        team: agent.team,
        persona: persona?.id ?? null,
        environment,
        visibility: input.kind === "chat" ? "private" : "team",
        title,
        createdBy: caller.principal,
        clientRequestId: input.clientRequestId,
        sandSandboxId: ref.sandboxId,
        sandSessionId: ref.sessionId,
        members,
      });
    } catch (cause) {
      // A concurrent retry made it first: Sand gave both the same session, so give the first record.
      const raced = await store.findCreated(caller.principal, input.clientRequestId);
      if (!raced) throw cause;
      return json({ conversation: await view(registry, raced), created: false });
    }
    if (input.kind === "thread") {
      // The first message of a thread is addressed to the agent: the web app starts a thread with an @mention of it.
      const first = await store.addThreadMessage({ conversationId: conversation.id, actor: caller.principal, clientRequestId: input.clientRequestId, content: input.content, addressed: true });
      await deliver(conversation, agent, caller, first, requestId);
      return json({ conversation: await view(registry, (await store.get(conversation.id))!), created: true }, 201);
    }
    const { promptId } = await sand.sendPrompt({ identity, sessionId: ref.sessionId, actor: caller.principal, actorName: caller.name, content: input.content, clientRequestId: requestId });
    await store.recordInput({ conversationId: conversation.id, actor: caller.principal, clientRequestId: input.clientRequestId, sandPromptId: promptId });
    return json({ conversation: await view(registry, (await store.get(conversation.id))!), created: true }, 201);
  }

  /**
   * Send the prompt of a thread's message that mentions the agent: the messages that it carries (the ones since the
   * last prompt that did not mention the agent), then the message. A retry sends the same text with the same request
   * ID: Sand gives the first prompt. When Sand refuses, the message is forgotten and its context waits for the next.
   */
  async function deliver(conversation: Conversation, agent: AgentDefinition, caller: Caller, message: ThreadMessage, requestId: string): Promise<string> {
    const { store, sand } = conversations();
    if (message.sandPromptId) return message.sandPromptId;
    const earlier = await store.contextOf(conversation.id, message.id);
    const names = await store.names([message.actor, ...earlier.map((entry) => entry.actor)]);
    const context = (entry: ThreadMessage): ContextMessage => ({
      name: (entry.actor === caller.principal ? caller.name : null) ?? names.get(entry.actor) ?? entry.actor,
      at: promptTime(entry.createdAt),
      text: entry.content,
    });
    let promptId: string;
    try {
      ({ promptId } = await sand.sendPrompt({
        identity: sandIdentity(agent, conversation.environment),
        sessionId: conversation.sandSessionId,
        actor: caller.principal,
        actorName: caller.name,
        content: threadPrompt(context(message), earlier.map(context)),
        clientRequestId: requestId,
      }));
    } catch (cause) {
      await store.dropThreadMessage(conversation.id, message.id);
      throw cause;
    }
    await store.recordInput({ conversationId: conversation.id, actor: caller.principal, clientRequestId: message.clientRequestId, sandPromptId: promptId });
    await store.setThreadPrompt(conversation.id, message.id, promptId);
    return promptId;
  }

  /**
   * A message in a thread: stored; when it mentions the agent, also a prompt with the messages before it. A message
   * that does not mention the agent starts no turn (`Message` with no status), also while a turn runs.
   */
  async function sendToThread(caller: Caller, conversation: Conversation, agent: AgentDefinition, input: z.infer<typeof MessageBody>) {
    const { store } = conversations();
    const requestId = await sandRequestId(`${conversation.id}\n${caller.principal}`, input.clientRequestId);
    const answer = async (message: ThreadMessage, created: boolean) => ({
      input: message.sandPromptId ? await store.findInput(conversation.id, caller.principal, input.clientRequestId) : null,
      message: threadMessageView(message, caller.name),
      created,
    });
    const found = await store.findThreadMessage(conversation.id, caller.principal, input.clientRequestId);
    if (found) {
      // A retry of a message that mentions the agent and that Sand did not get yet sends it.
      if (found.addressed && !found.sandPromptId) {
        await deliver(conversation, agent, caller, found, requestId);
        notify(conversation.id);
      }
      return answer((await store.findThreadMessage(conversation.id, caller.principal, input.clientRequestId))!, false);
    }
    // The last transcript seq first (one read), so that the message comes after the agent's last item.
    await transcript(conversation, agent, caller, conversation.sandLastSeq).catch(() => undefined);
    const addressed = mentionsAgent(input.content, agent);
    let message = await store.addThreadMessage({ conversationId: conversation.id, actor: caller.principal, clientRequestId: input.clientRequestId, content: input.content, addressed });
    if (message.addressed && !message.sandPromptId) {
      await deliver(conversation, agent, caller, message, requestId);
      message = (await store.findThreadMessage(conversation.id, caller.principal, input.clientRequestId))!;
    }
    notify(conversation.id);
    return answer(message, true);
  }

  /** Send a message. The answer is the person's message, with the ID that Sand's transcript gives it. */
  async function send(registry: Registry, caller: Caller, conversation: Conversation, agent: AgentDefinition, request: Request) {
    const { store, sand } = conversations();
    const write = canWrite(registry, conversation, caller);
    if (!write.allow) refuse(write);
    const input = await body(request, MessageBody);
    // A thread's message; a retry of a thread's message from before 0.6.0 (a receipt and no stored message) is as before.
    const legacy = async () =>
      !!(await store.findInput(conversation.id, caller.principal, input.clientRequestId)) && !(await store.findThreadMessage(conversation.id, caller.principal, input.clientRequestId));
    if (conversation.kind === "thread" && !(await legacy())) {
      return sendToThread(caller, conversation, agent, input);
    }
    const message = (promptId: string, at: string): Message => ({
      id: userItemId(promptId),
      seq: conversation.sandLastSeq,
      at,
      author: { kind: "person", principal: caller.principal, name: caller.name },
      text: input.content,
      status: "working",
    });
    const found = await store.findInput(conversation.id, caller.principal, input.clientRequestId);
    if (found) return { input: found, message: message(found.sandPromptId, found.createdAt), created: false };
    const { promptId } = await sand.sendPrompt({
      identity: sandIdentity(agent, conversation.environment),
      sessionId: conversation.sandSessionId,
      actor: caller.principal,
      actorName: caller.name,
      content: input.content,
      clientRequestId: await sandRequestId(`${conversation.id}\n${caller.principal}`, input.clientRequestId),
    });
    const receipt = await store.recordInput({ conversationId: conversation.id, actor: caller.principal, clientRequestId: input.clientRequestId, sandPromptId: promptId });
    notify(conversation.id);
    return { input: receipt, message: message(promptId, receipt.createdAt), created: true };
  }

  /**
   * Stop the running turn (docs/api.md): the members, as for a message. Agent Plane asks Sand as the agent host,
   * with the member as the actor, and records who stopped which prompt.
   */
  async function interrupt(registry: Registry, caller: Caller, conversation: Conversation, agent: AgentDefinition, request: Request) {
    const { store, sand } = conversations();
    const write = canWrite(registry, conversation, caller);
    if (!write.allow) refuse(write);
    // The body is optional.
    const input: z.infer<typeof InterruptBody> = request.headers.get("content-type")?.includes("json") ? await body(request, InterruptBody) : {};
    const page = await transcript(conversation, agent, caller, conversation.sandLastSeq);
    const running = page.open.find((prompt) => prompt.status === "processing");
    if (!running) {
      if (page.open.length > 0) throw new HttpError(409, "not_started", "the turn has not started yet; stop it when it runs");
      throw new HttpError(409, "not_working", "the agent is not working");
    }
    try {
      await sand.interrupt({
        identity: sandIdentity(agent, conversation.environment),
        sessionId: conversation.sandSessionId,
        actor: caller.principal,
        actorName: caller.name,
        clientRequestId: await sandRequestId(`${conversation.id}\ninterrupt\n${running.id}`, input.clientRequestId ?? caller.principal),
      });
    } catch (cause) {
      // Sand's 409: the prompt ended between the read and the interrupt.
      if (cause instanceof SandError && cause.status === 409) throw new HttpError(409, "not_working", "the agent is not working");
      throw cause;
    }
    await store.recordInterrupt(conversation.id, running.id, caller.principal);
    notify(conversation.id);
    return { interrupted: true, promptId: running.id };
  }

  /**
   * The agent's open questions while a prompt is open (Sand E2 and E6). Only `question` and `choice`: a chat session
   * has Sand's approval mode `auto`, so no permission request comes. A Sand before 0.33.0 has no list (404), and a
   * failed read gives no questions this time: the next read tries again.
   */
  async function openQuestions(conversation: Conversation, agent: AgentDefinition, caller: Caller, page: SandTranscript): Promise<QuestionView[]> {
    if (page.open.length === 0) return [];
    const { sand } = conversations();
    try {
      const requests = await sand.requests({ identity: sandIdentity(agent, conversation.environment), sessionId: conversation.sandSessionId, status: "open", actor: caller.principal });
      return requests.filter((entry) => entry.status === "open" && (entry.request.kind === "question" || entry.request.kind === "choice")).map(questionView);
    } catch (cause) {
      if (cause instanceof SandError) return [];
      throw cause;
    }
  }

  /**
   * Answer the agent's open question (docs/api.md, "Questions of the agent"): the people who can write, as for a
   * message. Agent Plane is the parent of the session and sends the answer as the agent host, with the person as the
   * actor. Sand checks the answer.
   */
  async function answer(registry: Registry, caller: Caller, conversation: Conversation, agent: AgentDefinition, questionId: string, request: Request) {
    const { sand } = conversations();
    const write = canWrite(registry, conversation, caller);
    if (!write.allow) refuse(write);
    const input = await body(request, AnswerBody);
    let result: { delivered: boolean; parked: boolean };
    try {
      result = await sand.answerRequest({
        identity: sandIdentity(agent, conversation.environment),
        sessionId: conversation.sandSessionId,
        requestId: questionId,
        actor: caller.principal,
        actorName: caller.name,
        resolution: { type: "answer", values: input.values ?? [], ...(input.fields ? { fields: input.fields } : {}) },
        clientRequestId: await sandRequestId(`${conversation.id}\nanswer\n${questionId}\n${caller.principal}`, input.clientRequestId),
      });
    } catch (cause) {
      if (cause instanceof SandError && cause.status === 400 && cause.code === "invalid_answer") {
        throw new HttpError(400, "invalid_answer", `${cause.message}. Change the answer and send it again.`);
      }
      if (cause instanceof SandError && (cause.status === 409 || cause.status === 404)) {
        throw new HttpError(409, "not_open", "the question is not open any more: another person answered it, the agent canceled it, or the turn ended. Read the conversation again.");
      }
      throw cause;
    }
    notify(conversation.id);
    return { answered: questionId, delivered: result.delivered, parked: result.parked };
  }

  /** Wait for a change: a message that this process sends, or Sand's turn. */
  async function waitChange(conversation: Conversation, agent: AgentDefinition, caller: Caller, open: SandTranscript["open"], ms: number, signal: AbortSignal, untilInput: boolean) {
    const { sand } = conversations();
    const stop = new AbortController();
    const both = AbortSignal.any([signal, stop.signal]);
    // At most 2 s for each step: the agent can write a message before its turn ends.
    const step = Math.min(ms, 2000);
    const running = open.find((prompt) => prompt.status === "processing") ?? open[0];
    const sandSide = running
      ? sand
          .waitPrompt({
            identity: sandIdentity(agent, conversation.environment),
            sessionId: conversation.sandSessionId,
            actor: caller.principal,
            promptId: running.id,
            timeoutSeconds: Math.max(1, Math.floor(step / 1000)),
            untilInput,
            signal: both,
          })
          .catch(() => sleep(step, both))
      : sleep(step, both);
    await Promise.race([sandSide, onNotify(conversation.id, both)]);
    stop.abort();
  }

  async function messages(registry: Registry, caller: Caller, conversation: Conversation, agent: AgentDefinition, request: Request, url: URL) {
    const { store } = conversations();
    // A whole number, or a thread's seq between two transcript seqs (a stored message).
    const after = Number(url.searchParams.get("after") ?? 0);
    if (!Number.isFinite(after) || after < 0) throw new HttpError(400, "invalid", "after must be a number, 0 or more");
    const wait = Number(url.searchParams.get("wait") ?? 0);
    if (!Number.isFinite(wait) || wait < 0 || wait > MAX_WAIT_SECONDS) throw new HttpError(400, "invalid", `wait must be a number of seconds from 0 to ${MAX_WAIT_SECONDS}`);
    const until = Date.now() + wait * 1000;
    const agentRef = { id: agent.id, displayName: agent.displayName };
    // The poll also answers at a change of the conversation's status (for example, working to idle) or of the turn's
    // phase (starting to working).
    let known: string | null = null;
    for (;;) {
      const page = await transcript(conversation, agent, caller, after);
      // The receipts, the interrupts and a thread's stored messages: one read.
      const { inputs, interrupts: stopped, threadMessages } = await store.transcriptState(conversation.id);
      const receipts = new Map([...inputs].map(([promptId, receipt]) => [promptId, { actor: receipt.actor, createdAt: receipt.createdAt }]));
      const lastPromptId = [...inputs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1)?.sandPromptId ?? null;
      const questions = await openQuestions(conversation, agent, caller, page);
      const turn = turnState(page, stopped, lastPromptId, questions.length > 0);
      // A new or a closed question also ends the poll.
      const state = `${conversationStatus(page)}/${turn.phase}/${questions.map((question) => question.id).join(",")}`;
      const changed = known === null ? conversationStatus(page) !== conversation.status : state !== known;
      known = state;
      // A thread: the people's messages are the stored ones (all those with a prompt hide the prompt's item).
      const stored = conversation.kind === "thread" ? threadMessages : [];
      const hidePrompts = new Set(stored.flatMap((message) => (message.sandPromptId ? [message.sandPromptId] : [])));
      const list = await toMessages(page, {
        agent: agentRef,
        names: (principals) => store.names(principals),
        times: (ids) => store.firstSeen(conversation.id, ids),
        receipts,
        stopped: new Set(stopped.keys()),
        hidePrompts,
      });
      // A message that mentions the agent and that Sand did not take yet is not shown (it gets the prompt's ID).
      const shown = stored.filter((message) => message.seq > after && (!message.addressed || message.sandPromptId));
      if (shown.length > 0) {
        const names = await store.names(shown.map((message) => message.actor));
        list.push(...shown.map((message) => threadMessageView(message, names.get(message.actor) ?? null, page, new Set(stopped.keys()))));
        list.sort((a, b) => a.seq - b.seq);
      }
      // The agent's work: tool calls and notices. Their times are this read's time when they are new.
      const at = store.timestamp();
      const activity = await toActivity(page, {
        times: (ids) => store.firstSeen(conversation.id, ids, at),
        ends: (ids) => store.endedAt(conversation.id, ids, at),
      });
      const left = until - Date.now();
      if (changed || list.some((message) => message.seq > after) || activity.length > 0 || left <= 0 || request.signal.aborted) {
        const cursor = Math.max(after, page.lastSeq, ...list.map((message) => message.seq));
        return json({ messages: list, activity, turn, questions, cursor, conversation: await view(registry, (await store.get(conversation.id))!) });
      }
      await waitChange(conversation, agent, caller, page.open, left, request.signal, questions.length === 0);
    }
  }

  // ------------------------------------------------------------------ routes

  async function conversationRoute(request: Request, registry: Registry, caller: Caller, parts: string[]): Promise<Response> {
    const { store, sand, environment } = conversations();
    const url = new URL(request.url);
    if (parts.length === 2) {
      if (request.method !== "GET") throw new HttpError(405, "method_not_allowed", "use GET");
      const agent = url.searchParams.get("agent") ?? undefined;
      const list = (await store.list(agent)).filter((conversation) => canRead(registry, conversation, caller).allow);
      return json({ conversations: await views(registry, list) });
    }
    const { conversation, agent } = await readable(registry, caller, decodeURIComponent(parts[2]!));

    if (parts.length === 3) {
      if (request.method !== "GET") throw new HttpError(405, "method_not_allowed", "use GET");
      const [fresh] = await refresh(registry, caller, [conversation]);
      return json({ conversation: await view(registry, fresh!) });
    }
    const action = parts[3];
    if (parts.length === 4 && (action === "messages" || action === "inputs")) {
      if (action === "messages" && request.method === "GET") return messages(registry, caller, conversation, agent, request, url);
      if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", action === "messages" ? "use GET or POST" : "use POST");
      const result = await send(registry, caller, conversation, agent, request);
      const status = result.created ? 201 : 200;
      return action === "messages" ? json({ message: result.message, created: result.created }, status) : json(result, status);
    }
    if (parts.length === 4 && action === "interrupt") {
      if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      return json(await interrupt(registry, caller, conversation, agent, request));
    }
    if (action === "questions" && parts.length === 4) {
      if (request.method !== "GET") throw new HttpError(405, "method_not_allowed", "use GET");
      const page = await transcript(conversation, agent, caller, conversation.sandLastSeq);
      return json({ questions: await openQuestions(conversation, agent, caller, page) });
    }
    if (action === "questions" && parts.length === 5) {
      if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      return json(await answer(registry, caller, conversation, agent, decodeURIComponent(parts[4]!), request));
    }
    if (parts.length === 4 && action === "events") {
      if (request.method !== "GET") throw new HttpError(405, "method_not_allowed", "use GET");
      if (conversation.environment !== environment) throw new HttpError(409, "other_environment", `this conversation is in the environment "${conversation.environment}"`);
      const after = Number(url.searchParams.get("after") ?? 0);
      if (!Number.isInteger(after) || after < 0) throw new HttpError(400, "invalid", "after must be a whole number, 0 or more");
      return json(await sand.events({ identity: sandIdentity(agent, conversation.environment), sessionId: conversation.sandSessionId, after, actor: caller.principal }));
    }
    throw new HttpError(404, "not_found", "no such path");
  }

  async function chatRoute(request: Request, registry: Registry, caller: Caller, parts: string[]): Promise<Response> {
    const { store } = conversations();
    if (parts.length === 2) {
      if (request.method === "GET") {
        const chats = (await store.chatsOf(caller.principal)).filter((conversation) => canRead(registry, conversation, caller).allow);
        return json({ chats: await views(registry, await refresh(registry, caller, chats)) });
      }
      if (request.method === "POST") {
        const input = await body(request, ChatBody);
        return createConversation(registry, caller, { ...input, kind: "chat" });
      }
      throw new HttpError(405, "method_not_allowed", "use GET or POST");
    }
    const { conversation } = await readable(registry, caller, decodeURIComponent(parts[2]!));
    if (conversation.kind !== "chat") throw new HttpError(404, "not_found", "no such chat");
    if (parts[3] !== "members" || parts.length > 5) throw new HttpError(404, "not_found", "no such path");
    if (!conversation.members.includes(caller.principal)) throw new HttpError(403, "not_member", "only a member of the chat can change its members");

    if (parts.length === 4) {
      if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      const input = await body(request, MemberBody);
      const principal = await checkMember(registry, conversation.agentId, input.principal);
      return json({ conversation: await view(registry, await store.addMember(conversation.id, principal, caller.principal)) });
    }
    if (request.method !== "DELETE") throw new HttpError(405, "method_not_allowed", "use DELETE");
    let principal: string;
    try {
      principal = parsePrincipal(decodeURIComponent(parts[4]!));
    } catch (cause) {
      throw new HttpError(400, "invalid", cause instanceof Error ? cause.message : String(cause));
    }
    if (principal !== caller.principal && caller.principal !== conversation.createdBy) {
      throw new HttpError(403, "not_allowed", "a member removes only self; the creator of the chat removes anyone");
    }
    return json({ conversation: await view(registry, await store.removeMember(conversation.id, principal)) });
  }

  async function roomRoute(request: Request, registry: Registry, caller: Caller, parts: string[]): Promise<Response> {
    const { store } = conversations();
    if (parts.length === 2) {
      if (request.method !== "GET") throw new HttpError(405, "method_not_allowed", "use GET");
      const rooms = new Map<string, ReturnType<typeof publicView>[]>();
      for (const agent of registry.agents.values()) {
        if (!canInvoke(registry, agent.id, caller).allow) continue;
        rooms.set(agent.team, [...(rooms.get(agent.team) ?? []), publicView(agent)]);
      }
      return json({ rooms: [...rooms.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([team, agents]) => ({ team, agents })) });
    }
    const team = decodeURIComponent(parts[2]!);
    if (![...registry.agents.values()].some((agent) => agent.team === team)) throw new HttpError(404, "not_found", `there is no room "${team}"`);
    if (parts.length !== 4 || parts[3] !== "threads") throw new HttpError(404, "not_found", "no such path");
    if (request.method === "GET") {
      const threads = (await store.threadsOf(team)).filter((conversation) => canRead(registry, conversation, caller).allow);
      return json({ threads: await views(registry, await refresh(registry, caller, threads)) });
    }
    if (request.method === "POST") {
      const input = await body(request, ThreadBody);
      const agent = registry.agents.get(input.agentId);
      if (agent && agent.team !== team) throw new HttpError(400, "wrong_room", `the agent "${input.agentId}" is in the room "${agent.team}", not "${team}"`);
      return createConversation(registry, caller, { ...input, kind: "thread" });
    }
    throw new HttpError(405, "method_not_allowed", "use GET or POST");
  }

  let runsApi: ReturnType<typeof createRunsApi> | undefined;
  if (options.runs && options.conversations) {
    const conversations = options.conversations;
    const now = options.runs.now ?? (() => new Date());
    const gateway = conversations.gateway || "default";
    const hooks = options.runs.webhooks;
    const webhooks = hooks ? new Webhooks({ store: options.runs.store, callers: hooks.callers, token: hooks.token, now, fetch: hooks.fetch, log: hooks.log }) : undefined;
    const engine = new RunEngine({
      store: options.runs.store,
      sand: conversations.sand,
      session: (run) => runSession(options.registry(), gateway, run, options.runs?.tools?.gateway),
      now,
      sessionLimits: options.runs.sessionLimits,
      inactivitySeconds: options.runs.inactivitySeconds,
      sandboxCleanup: options.runs.sandboxCleanup,
      log: options.runs.log,
      // A webhook for each change of status.
      onChange: async (run, before) => {
        // A change of status, or of the open questions (a run that waits for its person): the caller reads the run.
        const asked = (r: typeof run) => r.waiting?.questions.map((q) => q.id).join() ?? "";
        if (run.status !== before.status || asked(run) !== asked(before)) await webhooks?.changed(run);
      },
    });
    runsApi = createRunsApi({
      store: options.runs.store,
      engine,
      environment: conversations.environment,
      gateway,
      sand: conversations.sand,
      now,
      newId: options.runs.newId,
      webhooks,
      callers: hooks?.callers,
      retentionDays: options.runs.retentionDays,
      sandWebUrl: options.runs.sandWebUrl,
    });
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const get = request.method === "GET" || request.method === "HEAD";
    if (url.pathname === "/healthz") return json({ ok: true });
    if (url.pathname === "/v1/version") return json({ version: options.version ?? "dev", api: API_VERSION, requires: REQUIRES, features: [...FEATURES] });
    if (url.pathname === "/config.json") {
      if (!get) return error(405, "method_not_allowed", "use GET");
      return options.config ? json(options.config) : error(404, "not_found", "no client configuration");
    }
    if (parts[0] !== "v1") {
      if (get && options.web) return options.web(request);
      return error(404, "not_found", "no such path");
    }
    if (url.pathname === "/v1/openapi.json") {
      if (!get) return error(405, "method_not_allowed", "use GET");
      // No sign-in: the paths and the shared shapes. A token: also the run personas that the caller may invoke (A5).
      // A token that is not valid is a 401 (not the smaller document), so that the caller sees why.
      let reader: Caller;
      try {
        reader = await options.authenticate(request);
      } catch (cause) {
        if (!(cause instanceof AuthError)) throw cause;
        if (!request.headers.has("authorization")) return json(openApiDocument(options.version ?? "dev"));
        return error(401, "unauthenticated", `${cause.message}. Send no token to get the document without the run personas.`);
      }
      return json(openApiDocument(options.version ?? "dev", openApiPersonas(options.registry(), reader)));
    }

    const runPath = parts[1] === "runs";
    if (parts[1] === "services" && parts[2] === "orchestra") {
      // Orchestra's own paths (Orchestra docs/design/project-agents.md §7): for its service identity only.
      const orchestra = options.orchestra;
      const projectAgents = parts.length === 6 && parts[3] === "projects" && parts[5] === "agents";
      if (!orchestra || !projectAgents) return error(404, "not_found", "no such path");
      let orchestraCaller: Caller;
      try {
        orchestraCaller = await options.authenticate(request);
      } catch (cause) {
        if (cause instanceof AuthError) return error(401, "unauthenticated", cause.message);
        throw cause;
      }
      const isOrchestra = !!orchestraCaller.serviceId && orchestraCaller.serviceId === orchestra.appId.toLowerCase() && orchestraCaller.roles.includes(INVOKE_ROLE);
      if (!isOrchestra) return error(403, "forbidden", "only Orchestra's service identity calls this path");
      if (!get) return error(405, "method_not_allowed", "use GET");
      // A key has no characters that need encoding: the path segment is the key.
      const key = parts[4]!;
      if (!ProjectKey.safeParse(key).success) return error(400, "invalid", "the path does not have an Orchestra project key");
      return json(orchestraProjectAgents(options.registry(), key, options.conversations?.gateway || "default"));
    }
    if (parts[1] === "run-tools") {
      // The output tools of runs (MCP), for Sand's gateway only.
      const tools = options.runs?.tools;
      if (!tools || !options.runs || url.pathname !== "/v1/run-tools/mcp") return error(404, "not_found", "no such path");
      let sandCaller: Caller;
      try {
        sandCaller = await options.authenticate(request);
      } catch (cause) {
        if (cause instanceof AuthError) return error(401, "unauthenticated", cause.message);
        throw cause;
      }
      if (sandCaller.principal !== tools.caller) return error(403, "forbidden", "only Sand's gateway calls the output tools");
      const store = options.runs.store;
      return handleRunTools(
        request,
        request.headers.get("x-sand-session"),
        {
          store,
          output: (run) => loadedRun(options.registry(), run)?.loaded.output ?? null,
          now: options.runs.now ?? (() => new Date()),
        },
        request.headers.get("x-sand-principal"),
      );
    }
    let caller: Caller;
    try {
      caller = await options.authenticate(request);
    } catch (cause) {
      if (cause instanceof AuthError) return runPath ? problem(401, "unauthorized", cause.message) : error(401, "unauthenticated", cause.message);
      throw cause;
    }
    // A service (A3) may list the agents, read a run persona and use the run API. Nothing else.
    if (caller.serviceId) {
      const allowed =
        runPath ||
        url.pathname === "/v1/me" ||
        (get && parts[1] === "agents" && (parts.length === 2 || (parts.length === 5 && parts[3] === "personas")));
      if (!allowed) return error(403, "service_not_allowed", "a service can list the agents and use the run API only");
    }
    if (runPath) {
      if (!runsApi) return problem(503, "unavailable", "runs are not configured on this deployment (they need Sand)");
      return runsApi.handle(request, options.registry(), caller, parts, url);
    }
    if (caller.principal.startsWith("user:")) options.onActivity?.(caller);
    // The people list: each person who signs in, with the name, groups and roles of the last sign-in.
    if (options.conversations && caller.principal.startsWith("user:")) await options.conversations.store.touchPerson(caller);
    const registry = options.registry();

    if (parts.length === 2 && parts[1] === "me" && get) {
      return json({ principal: caller.principal, name: caller.name, groups: caller.groups, roles: caller.roles });
    }
    if (parts.length === 2 && parts[1] === "people" && get) {
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
      return json({ people: (await conversations().store.people(q)).map(({ principal, name }) => ({ principal, name })) });
    }
    if (parts.length === 2 && parts[1] === "agents" && get) {
      const agents = [...registry.agents.values()].filter(
        (agent) => canInvoke(registry, agent.id, caller).allow && (!caller.serviceId || agent.runPersonas.length > 0),
      );
      return json({ agents: agents.map(publicView) });
    }
    if (parts.length === 5 && parts[1] === "agents" && parts[3] === "personas" && get) {
      const agent = registry.agents.get(decodeURIComponent(parts[2]!));
      if (!agent || !canInvoke(registry, agent.id, caller).allow) return error(404, "not_found", "no such agent");
      const id = decodeURIComponent(parts[4]!);
      const persona = agent.runPersonas.find((entry) => entry.id === id);
      if (persona) return json(runPersonaDetail(registry, agent, persona));
      const chat = agent.personas.find((entry) => entry.id === id);
      if (chat) return json({ agent: agent.id, id: chat.id, kind: "conversation", description: chat.description });
      return error(404, "not_found", `the agent "${agent.id}" has no persona "${id}"`);
    }
    if (parts.length === 2 && parts[1] === "directory" && get) {
      return json({
        agents: [...registry.agents.values()].map((agent) => ({
          id: agent.id,
          displayName: agent.displayName,
          description: agent.description,
          team: agent.team,
          canInvoke: canInvoke(registry, agent.id, caller).allow,
        })),
      });
    }
    if (parts[1] === "agents" && parts.length >= 3) {
      const id = decodeURIComponent(parts[2]!);
      const agent = registry.agents.get(id);
      if (!agent) return error(404, "not_found", `there is no agent "${id}"`);
      if (parts.length === 4 && parts[3] === "conversations" && request.method === "POST") {
        // Phase 1: a chat with one member, or a thread with `visibility: "team"`.
        const input = await body(request, LegacyCreateBody);
        return createConversation(registry, caller, {
          agentId: id,
          kind: input.visibility === "team" ? "thread" : "chat",
          content: input.input,
          clientRequestId: input.clientRequestId,
          persona: input.persona,
          title: input.title,
        });
      }
      if (!get) return error(405, "method_not_allowed", "use GET");
      const invoke = canInvoke(registry, id, caller);
      const maintain = canMaintain(registry, id, caller);
      if (parts.length === 4 && parts[3] === "access") {
        return json({ agent: id, principal: caller.principal, invoke: decisionView(invoke), maintain: decisionView(maintain) });
      }
      if (parts.length === 3) {
        const users = [...agent.sponsors, ...agent.maintainers.users, ...agent.invoke.users].map((id) => `user:${id}`);
        const names = (await options.conversations?.store.names(users)) ?? new Map<string, string | null>();
        return json(agentDetail(registry, agent, caller, { environment: options.conversations?.environment, gateway: options.conversations?.gateway || "default", names }));
      }
    }
    if (parts[1] === "chats") return chatRoute(request, registry, caller, parts);
    if (parts[1] === "rooms") return roomRoute(request, registry, caller, parts);
    if (parts[1] === "conversations") return conversationRoute(request, registry, caller, parts);
    return error(get ? 404 : 405, get ? "not_found" : "method_not_allowed", get ? "no such path" : "no such path for this method");
  }

  const handler = async (request: Request) => {
    try {
      return await route(request);
    } catch (cause) {
      if (cause instanceof HttpError) return error(cause.status, cause.code, cause.message);
      if (cause instanceof UnavailableError) {
        const response = error(503, "unavailable", cause.message);
        response.headers.set("Retry-After", String(cause.retryAfterSeconds));
        return response;
      }
      // A Sand refusal is a fault of this deployment (its settings or its records), not of the caller.
      if (cause instanceof SandError) return error(502, "sand", `Sand refused the call (${cause.status}): ${cause.message}`);
      throw cause;
    }
  };
  return Object.assign(handler, { sweepRuns: async () => runsApi?.sweep(), settleRuns: async () => runsApi?.settled() });
}
