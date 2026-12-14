import { z } from "zod";
import { AgentRunError, ERROR_CODE_LIST } from "./errors.ts";

// The Agent Run API's request and resource shapes (docs/specs/agent-run-api.md), the same as Agent Plane's typed runs
// (nquandt/agentplane `docs/runs.md`, `src/runs/api.ts`, `src/runs/openapi.ts`; platform ADR 0013 with amendments 4
// to 8). A run persona holds the instructions, the skills and both schemas; the caller sends `input`, checked
// against the persona's input schema, and reads `outputs` (set by the agent with `set_<field>` tools), `missing`
// and `invalid` in every state.
//
// Requests are parsed as strictly as Agent Plane parses them, so a request this package accepts, the host accepts
// (but for the input check, which needs the persona's schema). Resources are parsed loosely (extra fields pass), so a
// host can add fields without breaking a client.

export const LIMITS = {
  metadataKeys: 16,
  metadataValueChars: 256,
  correlationIdChars: 128,
  maxWaitSeconds: 25,
  /** At most this many resumes of a run (R-10). */
  maxResumes: 2,
} as const;

/** An agent or persona id (Agent Plane's `Name`). */
export const Name = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, "must be lower case letters, digits and '-'");

/** A metadata key: it becomes the Sand label `agentplane.meta.<key>`. */
export const MetadataKey = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,47}$/, "must be 1-48 of a-z, 0-9, '.', '_' and '-'");

export const Metadata = z
  .record(MetadataKey, z.string().max(LIMITS.metadataValueChars))
  .refine((m) => Object.keys(m).length <= LIMITS.metadataKeys, `at most ${LIMITS.metadataKeys} keys`);

export const ModelHint = z
  .object({ provider: z.string().min(1).max(64), name: z.string().min(1).max(128).optional() })
  .strict();
export type ModelHint = z.infer<typeof ModelHint>;

/** Limits a caller may ask for: never more than the persona's. */
export const RunLimitsRequest = z
  .object({
    timeoutSeconds: z.int().min(1).max(86_400).optional(),
    maxTurns: z.int().min(1).max(1000).optional(),
  })
  .strict();
export type RunLimitsRequest = z.infer<typeof RunLimitsRequest>;

/**
 * The run's owner: whose work it is, so whose inference pays and whose Git login and pull requests the run uses.
 * `service`: the agent's own work (the Judge). `on-behalf-of`: a person's work (a Draft an engineer starts; Footing
 * ADR-0018, amendment 2026-12-11); `subject` is the person's Entra object id, and the host runs it in that person's
 * Sand context. A host that does not list the feature `identity.on-behalf-of` refuses it with `unsupported_feature`
 * (Agent Plane today: platform ADR 0013 R-7). A team agent's work is a later mode of this union.
 */
export const OWNER_MODES = ["service", "on-behalf-of"] as const;
export type OwnerMode = (typeof OWNER_MODES)[number];
export const Identity = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("service") }).strict(),
  z.object({ mode: z.literal("on-behalf-of"), subject: z.string().min(1).max(128) }).strict(),
]);
export type Identity = z.infer<typeof Identity>;

/**
 * A webhook for each change of status (Standard Webhooks; `webhooks.ts`). `https` on port 443, on a host that is
 * registered in Agent Plane for the caller; else `invalid_request`.
 */
export const Callback = z.object({ url: z.string().min(1).max(2048) }).strict();

/**
 * The fields of the first contract that a run persona holds now: `prompt` is `invalid_request`, `skills` and
 * `output` are `unsupported_feature` (amendment 5).
 */
export const PERSONA_FIELDS = ["prompt", "skills", "output"] as const;
/** Fields of the first contract that Agent Plane does not take yet: `unsupported_feature`. */
export const LATER_FIELDS = ["workspace", "connections", "mcpServers"] as const;

export const AgentRunRequest = z
  .object({
    /** An agent id from `GET /v1/agents`. */
    agent: Name,
    /** A run persona of the agent. Default: the agent's first run persona. Unknown: `invalid_request`. */
    persona: Name.optional(),
    /**
     * The run's input, checked by the host against the persona's input schema: missing or not matching is
     * `invalid_input`, with `errors` (an object, since an input schema has an object root).
     */
    input: z.unknown().optional(),
    /** The person who asked, for the record (`user:<Entra object id>`). Gives no credentials. */
    requestedBy: z
      .string()
      .regex(/^user:[0-9a-f-]{36}$/i, "must be user:<object ID>")
      .optional(),
    /** Written on every log line and Sand label of the run (`agentplane.correlation-id`). */
    correlationId: z.string().min(1).max(LIMITS.correlationIdChars).optional(),
    /** Echoed on the run; each key becomes the Sand label `agentplane.meta.<key>`. */
    metadata: Metadata.optional(),
    /** A model the persona allows (`model` or `models`); else `model_not_allowed`. */
    model: ModelHint.optional(),
    limits: RunLimitsRequest.optional(),
    identity: Identity.optional(),
    callback: Callback.optional(),
  })
  .strict();
export type AgentRunRequest = z.input<typeof AgentRunRequest>;
export type ParsedAgentRunRequest = z.output<typeof AgentRunRequest>;

/**
 * Reads a request body as Agent Plane does (`readBody`): the old fields first (`prompt` → `invalid_request`;
 * `skills`, `output`, `workspace`, `connections`, `mcpServers` → `unsupported_feature`), then the strict schema
 * (`invalid_request` with `errors`), then an `identity.mode` this contract does not know → `unsupported_feature`. A
 * host refuses `on-behalf-of` itself when it does not list `identity.on-behalf-of`. The input is checked later,
 * against the persona's input schema.
 */
export function parseRunRequest(data: unknown): ParsedAgentRunRequest {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    for (const field of PERSONA_FIELDS) {
      if (record[field] !== undefined) {
        throw new AgentRunError(
          field === "prompt" ? "invalid_request" : "unsupported_feature",
          `"${field}" is not taken: the run persona holds the instructions, the skills and the output schema; send "input", checked against the persona's input schema`,
        );
      }
    }
    for (const field of LATER_FIELDS) {
      if (record[field] !== undefined) throw new AgentRunError("unsupported_feature", `"${field}" is not supported`);
    }
    const identity = record.identity as { mode?: unknown } | undefined;
    if (
      identity &&
      typeof identity === "object" &&
      identity.mode !== undefined &&
      !(OWNER_MODES as readonly unknown[]).includes(identity.mode)
    ) {
      throw new AgentRunError(
        "unsupported_feature",
        `identity.mode "${String(identity.mode)}": the owner is "service" or "on-behalf-of"`,
      );
    }
  }
  const parsed = AgentRunRequest.safeParse(data);
  if (!parsed.success) {
    const errors = issuesOf(parsed.error);
    throw new AgentRunError("invalid_request", "the request is not valid", 400, errors);
  }
  return parsed.data;
}

export const RUN_STATUSES = ["queued", "running", "resuming", "succeeded", "failed", "cancelled", "timed_out"] as const;
export const RunStatus = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatus>;
export const TERMINAL_STATUSES: readonly RunStatus[] = ["succeeded", "failed", "cancelled", "timed_out"];
export const isTerminal = (s: RunStatus): boolean => TERMINAL_STATUSES.includes(s);
/** `queued`, `running` and `resuming` (Agent Plane resumes a run after a lost session or a failed turn). */
export const isActive = (s: RunStatus): boolean => !isTerminal(s);

export const ArtifactRef = z.looseObject({
  name: z.string().min(1),
  mediaType: z.string().min(1),
  sizeBytes: z.int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  href: z.string().min(1),
});
export type ArtifactRef = z.infer<typeof ArtifactRef>;

export const Usage = z.looseObject({
  inputTokens: z.number().min(0).optional(),
  outputTokens: z.number().min(0).optional(),
  costUsd: z.number().min(0).optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
});
export type Usage = z.infer<typeof Usage>;

export const RunResult = z.looseObject({
  /** The outputs, valid against the persona's output schema (present when `succeeded`). */
  output: z.unknown().optional(),
  /** The agent's last message. */
  text: z.string().optional(),
  /** Empty in this version (Sand S6): the agent pushes a branch, and names it in an output. */
  artifacts: z.array(ArtifactRef).default([]),
  usage: Usage.optional(),
});
export type RunResult = z.infer<typeof RunResult>;

export const RunError = z.looseObject({
  /** A run error code; a host may send one this version doesn't know, so any string parses. */
  code: z.string().min(1),
  message: z.string(),
  retryable: z.boolean().optional(),
});
export type RunError = z.infer<typeof RunError>;

/** An output whose last set failed, with the problems (`/` for rules of the whole output). */
export const InvalidOutput = z.looseObject({ field: z.string(), problems: z.array(z.string()) });
export type InvalidOutput = z.infer<typeof InvalidOutput>;

export const RunLimits = z.looseObject({
  timeoutSeconds: z.int().min(1),
  maxTurns: z.int().min(1).optional(),
});

export const AgentRun = z.looseObject({
  id: z.string().min(1),
  agent: z.string().min(1),
  persona: z.string().min(1),
  status: RunStatus,
  requestedBy: z.string().optional(),
  correlationId: z.string().optional(),
  identity: z.looseObject({ mode: z.string(), subject: z.string().optional() }).default({ mode: "service" }),
  metadata: z.record(z.string(), z.string()).default({}),
  /** The input as sent. */
  input: z.unknown(),
  /** `<provider>/<name>` of the model the run uses, when the persona or the caller named one. */
  model: z.string().optional(),
  limits: RunLimits,
  createdAt: z.string().min(1),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  /** `createdAt` + `timeoutSeconds`. A resume does not move it. */
  deadlineAt: z.string().min(1),
  /** The last change of the run (the caller's stale rule reads it). */
  updatedAt: z.string().min(1),
  /** The run is kept at least until then (7 days after its end); null while it is active. */
  expiresAt: z.string().nullable(),
  callback: z.looseObject({ url: z.string() }).optional(),
  /** Resumes so far (at most 2). */
  resumes: z.int().min(0),
  /** The outputs that are set, each one valid. In every state, also `failed` (partial outputs). */
  outputs: z.record(z.string(), z.unknown()),
  /** Required outputs that are not set. */
  missing: z.array(z.string()),
  /** Outputs whose last set failed. */
  invalid: z.array(InvalidOutput),
  result: RunResult.nullable(),
  error: RunError.nullable(),
});
export type AgentRun = z.infer<typeof AgentRun>;

/** What a host offers (`features` of `GET /v1/agents`): Agent Plane's `FEATURES`. */
export const FEATURES = [
  "input.schema",
  "output.schema",
  "output.partial",
  "identity.service",
  "identity.on-behalf-of",
  "wait",
  "callback",
  "resume",
] as const;
export type Feature = (typeof FEATURES)[number];

export const PERSONA_KINDS = ["conversation", "run"] as const;

/** A persona as `GET /v1/agents` lists it: a conversation persona (chat) or a run persona (this API). */
export const PersonaSummary = z.looseObject({
  id: z.string().min(1),
  kind: z.enum(PERSONA_KINDS),
  description: z.string().optional(),
  /** The default run persona (the first one). */
  default: z.boolean().optional(),
});
export type PersonaSummary = z.infer<typeof PersonaSummary>;

/** The limits of a run persona: `hints` is the cap of hints with no progress (default 3, at most 10). */
export const PersonaLimits = z.looseObject({
  timeoutSeconds: z.int().min(1),
  maxTurns: z.int().min(1).optional(),
  hints: z.int().min(0).max(10).optional(),
});

/**
 * An agent as `GET /v1/agents` lists it. `features`, `limits` (of the default run persona) and `defaultModel` are
 * there when the agent has run personas. A service sees only the agents with run personas that it may invoke.
 */
export const AgentSummary = z.looseObject({
  id: z.string().min(1),
  displayName: z.string().optional(),
  description: z.string().optional(),
  team: z.string().optional(),
  visibility: z.string().optional(),
  personas: z.array(PersonaSummary).default([]),
  features: z.array(z.string()).optional(),
  limits: PersonaLimits.optional(),
  defaultModel: z.looseObject({ provider: z.string(), name: z.string().optional() }).optional(),
});
export type AgentSummary = z.infer<typeof AgentSummary>;

export const AgentList = z.looseObject({ agents: z.array(AgentSummary) });

/** `GET /v1/agents/{id}/personas/{persona}` of a run persona: its schemas, limits and models. */
export const RunPersona = z.looseObject({
  agent: z.string().min(1),
  id: z.string().min(1),
  kind: z.literal("run"),
  description: z.string().optional(),
  default: z.boolean().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()),
  limits: PersonaLimits,
  model: z.string().nullable().optional(),
  models: z.array(z.string()).default([]),
});
export type RunPersona = z.infer<typeof RunPersona>;

export const ProblemSchema = z.looseObject({
  type: z.string().optional(),
  title: z.string().optional(),
  status: z.int().optional(),
  detail: z.string().optional(),
  code: z.string().optional(),
  errors: z.array(z.string()).optional(),
});

/** Field problems of a zod error as `path: message`, for `invalid_request`. */
export function issuesOf(error: z.ZodError): string[] {
  return error.issues.map((i) => `${i.path.length ? i.path.join(".") : "(body)"}: ${i.message}`);
}

/** Every error code, for documents and tests. */
export const ERROR_CODE_ENUM = z.enum(ERROR_CODE_LIST as [string, ...string[]]);
