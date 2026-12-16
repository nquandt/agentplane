/**
 * The run API (docs/runs.md; platform ADR 0013, A2): `POST /v1/runs`, `GET /v1/runs/{id}`, `POST /v1/runs/{id}/cancel`,
 * `GET /v1/runs/{id}/artifacts/{name}`. Errors are RFC 9457 problem+json with a `code` (the conversation API keeps
 * its own error format).
 */
import { z } from "zod";
import { AUDITOR_ROLE, type Caller } from "../auth.ts";
import { canInvoke } from "../access.ts";
import type { LoadedRunPersona, Registry } from "../registry/load.ts";
import { instructionsKey } from "../registry/instructions.ts";
import type { AgentDefinition, RunPersona } from "../registry/schema.ts";
import { securityHeaders } from "../web.ts";
import { MAX_WAIT_SECONDS, RunEngine, sandOwner, type RunSession } from "./engine.ts";
import { AnswerBody, questionView } from "../questions.ts";
import { runMcpServers, runPrompt } from "./instructions.ts";
import { MAX_REPOSITORIES, narrowCapabilities, repositoryKey, sessionPolicy } from "./policy.ts";
import { validateJson, type JsonSchema } from "./json-schema.ts";
import { MCP_TOOL_ENFORCEMENT_FEATURE, SandError, type SandClient } from "../sand.ts";
import { outputState, type OutputState } from "./tools.ts";
import { callbackProblem, type WebhookCaller, type Webhooks } from "./webhooks.ts";
import { isTerminal, type RunRecord, type RunStore } from "./store.ts";

/** The error codes of the run API, with their status (Footing's table, and `invalid_input`). */
export const ERROR_CODES = {
  invalid_request: 400,
  invalid_input: 400,
  unknown_agent: 400,
  unsupported_feature: 400,
  model_not_allowed: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  method_not_allowed: 405,
  idempotency_conflict: 409,
  invalid_answer: 400,
  not_open: 409,
  unavailable: 503,
  internal: 500,
} as const;
export type ErrorCode = keyof typeof ERROR_CODES;

export class Problem extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly errors: string[] = [],
    readonly status: number = ERROR_CODES[code],
  ) {
    super(message);
  }
}

export function problem(status: number, code: string, detail: string, errors: string[] = []): Response {
  const headers = new Headers({ "content-type": "application/problem+json", "cache-control": "no-store" });
  securityHeaders(headers, false);
  const body = { type: `https://agentplane.dev/problems/${code}`, title: detail, status, detail, code, ...(errors.length ? { errors } : {}) };
  return new Response(JSON.stringify(body), { status, headers });
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  const headers = new Headers({ "cache-control": "no-store", ...extra });
  securityHeaders(headers, false);
  return Response.json(body, { status, headers });
}

/** What the run API offers (`features` of `GET /v1/agents`). */
export const FEATURES = ["input.schema", "output.schema", "output.partial", "identity.service", "identity.on-behalf-of", "wait", "callback", "resume", "questions.owner"] as const;

/** The owner modes of `identity.mode`: the agent's own work, or a person's (R-7). */
const IDENTITY_MODES = ["service", "on-behalf-of"];

/** Fields of Footing's first contract that a run persona holds now (platform ADR 0013, amendment 5). */
const PERSONA_FIELDS = ["prompt", "skills", "output"] as const;
/** Fields that this version does not take. */
const LATER_FIELDS = ["workspace", "connections", "mcpServers"] as const;

const Name = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, "must be lower case letters, digits and '-'");
const MetadataKey = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,47}$/, "must be 1-48 of a-z, 0-9, '.', '_' and '-'");

export const RunRequest = z
  .object({
    agent: Name,
    /** A run persona of the agent. Default: the agent's first run persona. */
    persona: Name.optional(),
    /** The input, checked against the persona's input schema. */
    input: z.unknown().optional(),
    /** The person who asked, for the record (`user:<object ID>`). Gives no credentials. */
    requestedBy: z.string().regex(/^user:[0-9a-f-]{36}$/i, "must be user:<object ID>").optional(),
    correlationId: z.string().min(1).max(128).optional(),
    metadata: z.record(MetadataKey, z.string().max(256)).refine((value) => Object.keys(value).length <= 16, "at most 16 keys").optional(),
    model: z.object({ provider: z.string().min(1).max(64), name: z.string().min(1).max(128).optional() }).strict().optional(),
    limits: z.object({ timeoutSeconds: z.int().min(1).max(86_400).optional(), maxTurns: z.int().min(1).max(1000).optional() }).strict().optional(),
    /**
     * The owner of the run: `service`, the agent's own work (the default); `on-behalf-of`, the work of the person in
     * `subject` (an object ID, or `user:<object ID>`), with the person's logins in Sand (R-7, docs/runs.md).
     */
    identity: z
      .discriminatedUnion("mode", [
        z.object({ mode: z.literal("service") }).loose(),
        z
          .object({
            mode: z.literal("on-behalf-of"),
            subject: z.string().regex(/^(user:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "must be the person's object ID, or user:<object ID>"),
          })
          .strict(),
      ])
      .optional(),
    /** A webhook for each change of status (docs/runs.md, "Webhooks"). The host must be registered for the caller. */
    callback: z.object({ url: z.string().min(1).max(2048) }).strict().optional(),
    /**
     * Who answers the agent's questions (docs/runs.md, "Questions"): `off` (the default) or `owner`, the person of
     * the run (`identity.subject`, else `requestedBy`). The run waits while a question is open.
     */
    questions: z.object({ route: z.enum(["off", "owner"]) }).strict().optional(),
  })
  .strict();
export type RunRequest = z.output<typeof RunRequest>;

const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;

export interface RunsOptions {
  store: RunStore;
  engine: RunEngine;
  environment: string;
  gateway: string;
  sand: SandClient;
  now: () => Date;
  newId?: () => string;
  /** The callers' registered callback hosts and secrets. Not set: `callback` is refused. */
  webhooks?: Webhooks;
  callers?: ReadonlyMap<string, WebhookCaller>;
  /** Days that a run is kept after its end (`expiresAt`), at least 7. */
  retentionDays?: number;
  /** Sand's web app (`AGENTPLANE_SAND_WEB_URL`): the run view links its session as `<url>/s/<session ID>`. */
  sandWebUrl?: string;
}

/** A run is kept at least this many days after its end (R-4). */
export const RETENTION_DAYS = 7;

const newRunId = () => `run_${crypto.randomUUID().replaceAll("-", "")}`;

/** The default run persona is the first one. */
export function runPersona(agent: AgentDefinition, id?: string): RunPersona | undefined {
  return id ? agent.runPersonas.find((persona) => persona.id === id) : agent.runPersonas[0];
}

/** `<provider>/<model>` of a model hint. */
const modelRef = (hint: { provider: string; name?: string }) => (hint.name ? `${hint.provider}/${hint.name}` : hint.provider);

/** The run personas of an agent as `GET /v1/agents` lists them. */
export function runPersonaViews(agent: AgentDefinition) {
  return agent.runPersonas.map((persona, index) => ({
    id: persona.id,
    kind: "run" as const,
    description: persona.description,
    ...(index === 0 ? { default: true } : {}),
  }));
}

/** A run persona with its schemas (`GET /v1/agents/{id}/personas/{persona}`). */
export function runPersonaDetail(registry: Registry, agent: AgentDefinition, persona: RunPersona) {
  const loaded = registry.runs.get(instructionsKey(agent.id, persona.id));
  return {
    agent: agent.id,
    id: persona.id,
    kind: "run" as const,
    description: persona.description,
    default: agent.runPersonas[0]?.id === persona.id,
    inputSchema: loaded?.input ?? null,
    outputSchema: loaded?.output ?? null,
    limits: persona.limits,
    model: persona.model ?? null,
    models: persona.models,
    tools: persona.tools,
  };
}

function sandIdentity(agent: AgentDefinition, environment: string): string | null {
  const env = agent.environments[environment];
  return env ? (env.sandIdentity ?? `${agent.id}-${environment}`) : null;
}

/** A Sand label value: at most 256 characters. A key: 1-63 of `a-z0-9.-_/`. */
const LABEL_KEY = /^[a-z0-9][a-z0-9._/-]{0,62}$/;

export function runLabels(run: RunRecord): Record<string, string> {
  const labels: Record<string, string> = {
    "agentplane.agent": run.agent,
    "agentplane.kind": "run",
    "agentplane.persona": run.persona,
    "agentplane.run": run.id,
  };
  if (run.correlationId) labels["agentplane.correlation-id"] = run.correlationId.slice(0, 256);
  for (const [key, value] of Object.entries(run.metadata)) {
    const name = `agentplane.meta.${key}`;
    if (Object.keys(labels).length >= 32) break;
    if (LABEL_KEY.test(name)) labels[name] = value.slice(0, 256);
  }
  return labels;
}

/** The loaded run persona of a run, from the registry of now. */
export function loadedRun(registry: Registry, run: RunRecord): { persona: RunPersona; loaded: LoadedRunPersona } | null {
  const agent = registry.agents.get(run.agent);
  const persona = agent && runPersona(agent, run.persona);
  const loaded = agent && persona ? registry.runs.get(instructionsKey(agent.id, persona.id)) : undefined;
  return persona && loaded ? { persona, loaded } : null;
}

/**
 * The session settings of a run, from the registry of now. `toolsGateway`: the Sand relay (host service name) of Agent Plane's
 * output tools (docs/runs.md, "Output tools"); not set, the agent gives its output as its last message.
 */
export function runSession(registry: Registry, gateway: string, run: RunRecord, toolsGateway?: string): RunSession | null {
  const found = loadedRun(registry, run);
  if (!found) return null;
  const { persona, loaded } = found;
  const agent = registry.agents.get(run.agent)!;
  // The agent, then the persona: each only narrows (src/runs/policy.ts). Sand adds the platform guard, the identity's
  // Git policy or the person's login, and the person's grant.
  const capabilities = narrowCapabilities(agent.capabilities, persona.capabilities);
  const servers = runMcpServers(persona, gateway, capabilities.pullRequest) ?? {};
  if (toolsGateway) servers[toolsGateway] = { gateway: toolsGateway, tools: ["*"] };
  const mode = toolsGateway ? "tools" : "message";
  return {
    instructions: loaded.instructions[mode],
    output: loaded.output,
    mode,
    hints: persona.limits.hints,
    ...(Object.keys(servers).length > 0 ? { mcp: { servers } } : {}),
    labels: runLabels(run),
    title: `run ${persona.id}: ${run.id}`.slice(0, 200),
    policy: sessionPolicy(agent.id, capabilities, run.repositories),
  };
}

/**
 * The repositories of a run that a person owns (levels 5 and 6 of src/runs/policy.ts): the persona's `fixed` keys and
 * the repositories that its `input` fields name, as Sand's keys. Sand refuses such a session without a list (S7), so
 * a run with none is refused here, unless it has no Git at all (`git: none`: an empty list).
 */
function personRepositories(agent: AgentDefinition, persona: RunPersona, input: unknown): string[] {
  const config = persona.repositories ?? { fixed: [], input: [] };
  const values = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const keys = new Map<string, string>();
  const problems: string[] = [];
  for (const entry of config.fixed) {
    const key = repositoryKey(entry);
    if (key) keys.set(key.toLowerCase(), key);
  }
  for (const field of config.input) {
    const value = values[field];
    if (value === undefined || value === null) continue;
    const key = typeof value === "string" ? repositoryKey(value) : null;
    if (key) keys.set(key.toLowerCase(), key);
    else problems.push(`/${field}: not a repository URL or key (owner/name, dev.azure.com/<org>/<project>/<repo> or <host>/<path>)`);
  }
  if (problems.length > 0) throw new Problem("invalid_input", "the input names a repository that Agent Plane cannot read", problems);
  if (keys.size > MAX_REPOSITORIES) throw new Problem("invalid_input", `a run for a person has at most ${MAX_REPOSITORIES} repositories; this one has ${keys.size}`);
  if (keys.size === 0 && narrowCapabilities(agent.capabilities, persona.capabilities).git !== "none") {
    throw new Problem(
      "invalid_request",
      `a run for a person needs its repository list (Sand S7), and the run persona "${persona.id}" with this input gives none: the persona names the repositories in "repositories" (fixed keys or input fields)`,
    );
  }
  return [...keys.values()];
}

/**
 * The owner of a run with `identity.mode: on-behalf-of` (R-7): `user:<object ID>`. A service names any person: Sand
 * checks the person's grant to that service. A person can start a run only for themselves (Agent Plane is then the
 * origin, and the person grants Agent Plane in Sand). An agent cannot.
 */
function personOwner(subject: string, caller: Caller): string {
  const objectId = subject.toLowerCase().replace(/^user:/, "");
  if (caller.serviceId) return `user:${objectId}`;
  if (caller.userId && caller.userId === objectId) return `user:${objectId}`;
  throw new Problem("forbidden", caller.userId ? "a person can start a run on behalf of themselves only" : "an agent cannot start a run on behalf of a person");
}

/** The canonical form of a request, for the idempotency check. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

async function sha256(text: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex");
}

/**
 * The run as the API gives it (Footing's `AgentRun`, with `persona`, `input`, `correlationId`). `outputs`, `missing`
 * and `invalid` are there in every state (amendment 6: partial outputs are part of the run). `output`: the persona's
 * output schema, for `missing` (not there when the persona is gone).
 */
export function runView(run: RunRecord, output?: JsonSchema | null, retentionDays = RETENTION_DAYS, sandWebUrl?: string) {
  const terminal = isTerminal(run.status);
  const expiresAt = run.finishedAt ? new Date(Date.parse(run.finishedAt) + retentionDays * 86_400_000).toISOString() : null;
  const state = output ? outputState(output, run.outputs, run.invalid) : { outputs: run.outputs ?? {}, missing: [], invalid: run.invalid ?? {} };
  return {
    id: run.id,
    agent: run.agent,
    persona: run.persona,
    status: run.status,
    ...(run.requestedBy ? { requestedBy: run.requestedBy } : {}),
    ...(run.correlationId ? { correlationId: run.correlationId } : {}),
    identity: run.owner ? { mode: "on-behalf-of" as const, subject: run.owner.slice("user:".length) } : { mode: "service" as const },
    metadata: run.metadata,
    input: run.input,
    ...(run.model ? { model: run.model } : {}),
    limits: { timeoutSeconds: run.timeoutSeconds, ...(run.maxTurns ? { maxTurns: run.maxTurns } : {}) },
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    deadlineAt: run.deadlineAt,
    updatedAt: run.updatedAt,
    expiresAt,
    ...(run.callbackUrl ? { callback: { url: run.callbackUrl } } : {}),
    resumes: run.resumes,
    // Route `owner`: the agent's open questions while the run waits for its person (docs/runs.md, "Questions").
    ...(run.questions === "owner" ? { questions: { route: "owner" as const, waiting: run.waiting ? { since: run.waiting.since, questions: run.waiting.questions } : null } } : {}),
    // The run's Sand session (the newest one, after a resume), for the people who debug the run. Sand decides who may
    // open it: its owner (the person of a run for a person), not every reader of the run.
    session: run.sessionId ? { id: run.sessionId, url: sandWebUrl ? `${sandWebUrl.replace(/\/+$/, "")}/s/${encodeURIComponent(run.sessionId)}` : null } : null,
    outputs: state.outputs,
    missing: state.missing,
    invalid: Object.entries(state.invalid).map(([field, problems]) => ({ field, problems })),
    result: run.status === "succeeded" ? { output: run.output, ...(run.text ? { text: run.text } : {}), artifacts: [] } : null,
    error: terminal && run.error ? { ...run.error, retryable: !NOT_RETRYABLE.includes(run.error.code) } : null,
  };
}

/** Run errors that the same request cannot mend: the caller cancelled, or Sand refused the run for good. */
const NOT_RETRYABLE = ["cancelled", "forbidden", "policy_required"];

/**
 * May this caller read the run? An agent's run: the caller who made it, the agent's sponsors, and the auditors. A
 * person's run (R-7) is private: the caller who made it and the person only.
 */
function canReadRun(registry: Registry, run: RunRecord, caller: Caller): boolean {
  if (run.caller === caller.principal) return true;
  if (run.owner) return run.owner === caller.principal;
  if (caller.roles.includes(AUDITOR_ROLE)) return true;
  const agent = registry.agents.get(run.agent);
  return Boolean(agent && caller.userId && agent.sponsors.includes(caller.userId));
}

export function createRunsApi(options: RunsOptions) {
  const { store, engine } = options;

  function prompt(run: RunRecord) {
    return runPrompt(run.input);
  }

  async function readBody(request: Request): Promise<RunRequest> {
    let data: unknown;
    try {
      data = await request.json();
    } catch {
      throw new Problem("invalid_request", "the body must be JSON");
    }
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const record = data as Record<string, unknown>;
      for (const field of PERSONA_FIELDS) {
        if (record[field] !== undefined) {
          throw new Problem(
            field === "prompt" ? "invalid_request" : "unsupported_feature",
            `"${field}" is not taken: the run persona holds the instructions, the skills and the output schema; send "input", checked against the persona's input schema`,
          );
        }
      }
      for (const field of LATER_FIELDS) {
        if (record[field] !== undefined) throw new Problem("unsupported_feature", `"${field}" is not supported by this version of Agent Plane`);
      }
      const mode = (record.identity as { mode?: unknown } | null | undefined)?.mode;
      if (mode !== undefined && !IDENTITY_MODES.includes(mode as string)) {
        throw new Problem("unsupported_feature", `identity.mode "${String(mode)}": Agent Plane runs the agent's own work ("service") or a person's ("on-behalf-of")`);
      }
    }
    const parsed = RunRequest.safeParse(data);
    if (!parsed.success) {
      throw new Problem(
        "invalid_request",
        "the request is not valid",
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "(body)"}: ${issue.message}`),
      );
    }
    return parsed.data;
  }

  async function create(request: Request, registry: Registry, caller: Caller): Promise<Response> {
    const key = request.headers.get("idempotency-key");
    if (!key || !IDEMPOTENCY_KEY.test(key)) throw new Problem("invalid_request", "the header Idempotency-Key is required (1-255 visible ASCII characters)");
    const req = await readBody(request);
    const agent = registry.agents.get(req.agent);
    if (!agent || agent.runPersonas.length === 0) throw new Problem("unknown_agent", agent ? `the agent "${req.agent}" has no run personas` : `there is no agent "${req.agent}"`);
    const decision = canInvoke(registry, agent.id, caller);
    if (!decision.allow) throw new Problem("forbidden", decision.message);
    const persona = runPersona(agent, req.persona);
    if (!persona) throw new Problem("invalid_request", `the agent "${agent.id}" has no run persona "${req.persona}"`);
    const loaded: LoadedRunPersona | undefined = registry.runs.get(instructionsKey(agent.id, persona.id));
    if (!loaded) throw new Problem("internal", `the run persona "${persona.id}" is not loaded`);
    const identity = sandIdentity(agent, options.environment);
    if (!identity) throw new Problem("unknown_agent", `the agent "${agent.id}" has no environment "${options.environment}"`);
    if (req.input === undefined) throw new Problem("invalid_input", "the request has no input", ["(input): required"]);
    const inputProblems = validateJson(loaded.input, req.input);
    if (inputProblems.length > 0) throw new Problem("invalid_input", "the input does not match the input schema of the persona", inputProblems);
    if (persona.tools.mcp.length > 0) {
      let supported: boolean;
      try {
        supported = await options.sand.supportsFeature(MCP_TOOL_ENFORCEMENT_FEATURE);
      } catch (cause) {
        if (!(cause instanceof SandError)) throw cause;
        throw new Problem("unavailable", `cannot check Sand's ${MCP_TOOL_ENFORCEMENT_FEATURE} feature: ${cause.message}`);
      }
      if (!supported) {
        throw new Problem(
          "unsupported_feature",
          `Sand must advertise "${MCP_TOOL_ENFORCEMENT_FEATURE}" in GET /v1/version to run persona "${persona.id}" with tools.mcp`,
        );
      }
    }
    // R-7: a person's run is the person's work, in their Sand context, on the repositories of the run only.
    const owner = req.identity?.mode === "on-behalf-of" ? personOwner(req.identity.subject, caller) : null;
    const repositories = owner ? personRepositories(agent, persona, req.input) : null;
    if (req.questions?.route === "owner" && !owner && !req.requestedBy) {
      throw new Problem("invalid_request", "questions.route \"owner\" needs a person to answer: identity on-behalf-of, or requestedBy");
    }

    let model: string | null = persona.model ?? null;
    if (req.model) {
      const asked = modelRef(req.model);
      const allowed = [persona.model, ...persona.models].filter((ref): ref is string => Boolean(ref));
      const match = allowed.find((ref) => ref === asked || (!req.model!.name && ref.startsWith(`${req.model!.provider}/`)));
      if (!match) throw new Problem("model_not_allowed", `the persona "${persona.id}" does not allow the model "${asked}"${allowed.length ? ` (allowed: ${allowed.join(", ")})` : ""}`);
      model = match;
    }
    const timeoutSeconds = Math.min(req.limits?.timeoutSeconds ?? persona.limits.timeoutSeconds, persona.limits.timeoutSeconds);
    const maxTurns = persona.limits.maxTurns ? Math.min(req.limits?.maxTurns ?? persona.limits.maxTurns, persona.limits.maxTurns) : (req.limits?.maxTurns ?? null);

    if (req.callback) {
      const refused = options.webhooks && options.callers ? callbackProblem(req.callback.url, caller.principal, options.callers) : "webhooks are not configured on this deployment: poll the run";
      if (refused) throw new Problem("invalid_request", refused);
    }

    const requestHash = await sha256(JSON.stringify(canonical({ ...req, persona: persona.id })));
    const now = options.now();
    const run: RunRecord = {
      id: (options.newId ?? newRunId)(),
      agent: agent.id,
      persona: persona.id,
      caller: caller.principal,
      callerName: caller.name,
      requestedBy: req.requestedBy?.toLowerCase() ?? null,
      owner,
      repositories,
      correlationId: req.correlationId ?? null,
      metadata: req.metadata ?? {},
      input: req.input,
      model,
      timeoutSeconds,
      maxTurns,
      idempotencyKey: key,
      requestHash,
      status: "queued",
      error: null,
      output: null,
      text: null,
      followUps: 0,
      outputs: null,
      invalid: null,
      stuckHints: 0,
      hintMark: 0,
      callbackUrl: req.callback?.url ?? null,
      resumes: 0,
      questions: req.questions?.route ?? "off",
      waiting: null,
      activitySeq: 0,
      activityAt: null,
      identity,
      sessionId: null,
      sandboxId: null,
      sandboxCleanup: null,
      sandboxCleanupAttempts: 0,
      sandboxCleanupError: null,
      promptId: null,
      cancelRequested: false,
      createdAt: now.toISOString(),
      startedAt: null,
      finishedAt: null,
      updatedAt: now.toISOString(),
      deadlineAt: new Date(now.getTime() + timeoutSeconds * 1000).toISOString(),
    };
    const stored = await store.insert(run);
    if (!stored.created && stored.run.requestHash !== requestHash) {
      throw new Problem("idempotency_conflict", "this Idempotency-Key was used for another request");
    }
    const next = stored.created ? await engine.advance(stored.run, prompt(stored.run)) : stored.run;
    return json(view(registry, next), stored.created ? 202 : 200, location(next));
  }

  function view(registry: Registry, run: RunRecord) {
    return runView(run, loadedRun(registry, run)?.loaded.output, options.retentionDays, options.sandWebUrl);
  }

  /**
   * Move every active run on, then send the webhooks that are due. Called every few seconds while Agent Plane is up
   * (main.ts), so that a run ends, resumes and calls back also when nobody reads it.
   */
  async function sweep() {
    for (const run of await store.active()) {
      try {
        await engine.advance(run, prompt(run));
      } catch (cause) {
        console.error(`agentplane: the sweep of ${run.id} failed: ${cause instanceof Error ? cause.message : cause}`);
      }
    }
    await engine.retryCleanups();
    await options.webhooks?.deliverDue();
  }

  function location(run: RunRecord): Record<string, string> {
    const headers: Record<string, string> = { location: `/v1/runs/${run.id}` };
    if (!isTerminal(run.status)) headers["retry-after"] = run.status === "queued" ? "5" : "2";
    return headers;
  }

  async function find(registry: Registry, caller: Caller, id: string): Promise<RunRecord> {
    const run = await store.get(id);
    if (!run || !canReadRun(registry, run, caller)) throw new Problem("not_found", `there is no run "${id}"`);
    return run;
  }

  /** The agent's open questions, read from Sand (route `owner` only; else none). */
  async function openQuestions(run: RunRecord) {
    if (run.questions !== "owner" || !run.sessionId || isTerminal(run.status)) return [];
    try {
      const requests = await options.sand.requests({ ...sandOwner(run), sessionId: run.sessionId, actor: answerer(run), status: "open" });
      return requests.filter((entry) => entry.status === "open" && (entry.request.kind === "question" || entry.request.kind === "choice")).map(questionView);
    } catch (cause) {
      if (cause instanceof SandError) throw new Problem("unavailable", `cannot read the questions from Sand: ${cause.message}`);
      throw cause;
    }
  }

  /** The person who answers the run's questions: the person of the run, else the person who asked for it. */
  const answerer = (run: RunRecord): string => run.owner ?? run.requestedBy ?? run.caller;

  /**
   * Answer the agent's open question (docs/runs.md, "Questions"). Who may: the run's person, or the caller that made the
   * run (an app that shows the question to the person and sends the answer for them). Agent Plane is the parent of the
   * session and sends the answer to Sand with the person as the actor. The first answer wins: a second gets `not_open`.
   */
  async function answer(request: Request, run: RunRecord, caller: Caller, questionId: string): Promise<RunRecord> {
    if (run.questions !== "owner") throw new Problem("not_open", "the run does not take answers: it was made without questions.route \"owner\"");
    if (isTerminal(run.status) || !run.sessionId) throw new Problem("not_open", `the run is ${run.status}: it has no open question`);
    const person = answerer(run);
    if (caller.principal !== person && caller.principal !== run.caller) throw new Problem("forbidden", "only the run's person, or the caller that made the run, may answer its questions");
    let data: unknown;
    try {
      data = await request.json();
    } catch {
      throw new Problem("invalid_request", "the body must be JSON");
    }
    const parsed = AnswerBody.safeParse(data);
    if (!parsed.success) {
      throw new Problem("invalid_request", "the answer is not valid", parsed.error.issues.map((issue) => `${issue.path.join(".") || "(body)"}: ${issue.message}`));
    }
    const input = parsed.data;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${run.id}\nanswer\n${questionId}\n${caller.principal}\n${input.clientRequestId}`));
    try {
      await options.sand.answerRequest({
        ...sandOwner(run),
        sessionId: run.sessionId,
        requestId: questionId,
        actor: person,
        actorName: caller.principal === person ? caller.name : null,
        resolution: { type: "answer", values: input.values ?? [], ...(input.fields ? { fields: input.fields } : {}) },
        clientRequestId: `ap-${Buffer.from(digest).toString("hex").slice(0, 32)}`,
      });
    } catch (cause) {
      if (cause instanceof SandError && cause.status === 400 && cause.code === "invalid_answer") throw new Problem("invalid_answer", `${cause.message}. Change the answer and send it again.`);
      if (cause instanceof SandError && (cause.status === 409 || cause.status === 404)) {
        throw new Problem("not_open", "the question is not open any more: it was answered, the agent canceled it, or the turn ended. Read the run again.");
      }
      if (cause instanceof SandError) throw new Problem("unavailable", `Sand did not take the answer: ${cause.message}`);
      throw cause;
    }
    return engine.advance(run, prompt(run));
  }

  async function route(request: Request, registry: Registry, caller: Caller, parts: string[], url: URL): Promise<Response> {
    const get = request.method === "GET" || request.method === "HEAD";
    if (parts.length === 2) {
      if (request.method !== "POST") throw new Problem("method_not_allowed", "use POST");
      return create(request, registry, caller);
    }
    const id = decodeURIComponent(parts[2]!);
    if (parts.length === 3) {
      if (!get) throw new Problem("method_not_allowed", "use GET");
      let run = await find(registry, caller, id);
      const raw = url.searchParams.get("wait");
      const wait = raw === null ? 0 : Number(raw);
      if (!Number.isFinite(wait) || wait < 0 || wait > MAX_WAIT_SECONDS) throw new Problem("invalid_request", `wait must be a number of seconds from 0 to ${MAX_WAIT_SECONDS}`);
      run = wait > 0 ? await engine.wait(run, prompt(run), wait, request.signal) : await engine.advance(run, prompt(run));
      return json(view(registry, run), 200, location(run));
    }
    if (parts.length === 4 && parts[3] === "cancel") {
      if (request.method !== "POST") throw new Problem("method_not_allowed", "use POST");
      const run = await engine.cancel(await find(registry, caller, id));
      return json(view(registry, run), 202, location(run));
    }
    if (parts[3] === "questions" && parts.length === 4) {
      if (!get) throw new Problem("method_not_allowed", "use GET");
      const run = await find(registry, caller, id);
      return json({ questions: await openQuestions(run) }, 200);
    }
    if (parts[3] === "questions" && parts.length === 5) {
      if (request.method !== "POST") throw new Problem("method_not_allowed", "use POST");
      const run = await answer(request, await find(registry, caller, id), caller, decodeURIComponent(parts[4]!));
      return json(view(registry, run), 200, location(run));
    }
    if (parts.length === 5 && parts[3] === "artifacts") {
      if (!get) throw new Problem("method_not_allowed", "use GET");
      await find(registry, caller, id);
      throw new Problem("not_found", `the run has no artifact "${decodeURIComponent(parts[4]!)}": artifacts come with Sand S6 (the agent pushes its branch instead)`);
    }
    throw new Problem("not_found", "no such path");
  }

  return {
    sweep,
    /** Wait for the sandbox cleanups that are under way (tests). */
    settled: () => engine.settled(),
    async handle(request: Request, registry: Registry, caller: Caller, parts: string[], url: URL): Promise<Response> {
      try {
        return await route(request, registry, caller, parts, url);
      } catch (cause) {
        if (cause instanceof Problem) return problem(cause.status, cause.code, cause.message, cause.errors);
        throw cause;
      }
    },
  };
}
