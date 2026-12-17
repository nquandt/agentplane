/**
 * The schema of the agent registry (platform `docs/agent-plane.md` §3).
 *
 * A registry is a folder in a git repository:
 *
 *   pools.yaml                 the pools that agents can run on
 *   agents/<id>.yaml           one agent definition for each file; the file name is the ID
 *   agents/<id>/...            files that a definition names, such as persona instructions
 *
 * The schema checks one file. The checks across files (unique IDs, A2A edges, pools) are in check.ts.
 */
import { z } from "zod";

const ID = /^[a-z][a-z0-9-]{0,62}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An ID of an agent, persona, pool, team or upstream: lower case letters, digits and "-", starting with a letter. */
export const Id = z.string().regex(ID, "must be lower case letters, digits and '-', and start with a letter (63 characters at most)");

/** An Entra object ID or client ID. Stored in lower case. */
export const Guid = z
  .string()
  .regex(GUID, "must be an Entra object ID or client ID (a GUID)")
  .transform((value) => value.toLowerCase());

/** People: Entra groups first, single object IDs where a group does not fit. */
export const Principals = z
  .object({
    groups: z.array(Guid).default([]),
    users: z.array(Guid).default([]),
  })
  .strict();

/** Who may invoke an agent: people (groups and users) and services (A3: the app IDs of service principals). */
export const Invokers = z
  .object({
    groups: z.array(Guid).default([]),
    users: z.array(Guid).default([]),
    /** The app (client) IDs of services with the app role `AgentPlane.Invoke`. A service can only start runs. */
    services: z.array(Guid).default([]),
  })
  .strict();

export const Tier = z.enum(["read", "write", "destructive"]);

/** A declared maximum grant: the agent can use this upstream up to this tier. For review and the elevation check. */
export const Grant = z
  .object({
    upstream: Id,
    maxTier: Tier,
    note: z.string().optional(),
  })
  .strict();

/** A grant that the invoke group does not have. A sponsor approves it, with a reason. */
export const Elevation = z
  .object({
    upstream: Id,
    reason: z.string().min(1, "must give the reason"),
    approvedBy: Guid,
  })
  .strict();

/** A functional role of the agent. It can only narrow the agent's grants. */
export const Persona = z
  .object({
    id: Id,
    description: z.string().min(1),
    /** The Switchboard profile that the session gets. Sand binds it; the sandbox cannot choose it. */
    switchboardProfile: Id.optional(),
    /** A path relative to the folder agents/<id>/. */
    instructions: z.string().min(1).optional(),
  })
  .strict();

/** A path relative to the folder agents/<id>/. The check makes sure that it stays inside. */
const AgentFile = z.string().min(1).max(300);

/** `<provider>/<model>`, as Sand's `model` field takes it, for example `github-copilot/gpt-5-mini`. */
export const ModelRef = z.string().regex(/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:-]*$/, "must be <provider>/<model>, for example github-copilot/gpt-5-mini");

/** The largest deadline and turn limit of a run persona. A run can ask for less, never for more. */
export const RunLimits = z
  .object({
    /** The longest run, from the create call. Default 900 s (15 minutes). */
    timeoutSeconds: z.int().min(1).max(86_400).default(900),
    /** The most model requests of the agent (Sand S5). Not set: no turn limit. */
    maxTurns: z.int().min(1).max(1000).optional(),
    /**
     * Hints with no progress before the run fails (platform ADR 0013 amendment 6): a hint goes out when a turn ends
     * with an output missing or not valid; it counts only when no new valid output was set after it. Default 3.
     */
    hints: z.int().min(0).max(10).default(3),
  })
  .strict();

/**
 * The tool profile of a run persona (platform ADR 0013, decision 6).
 * - `mcp`: the granted upstreams whose gateway tools the run gets. Default none. Agent Plane enforces it (the
 *   session's MCP servers).
 * - `shell`, `web`: false asks the agent not to use them. Sand has no tool profile yet (S4): until then it is an
 *   instruction (layer 4), and `agentplane check` warns.
 */
export const RunTools = z
  .object({
    shell: z.boolean().default(true),
    web: z.boolean().default(true),
    mcp: z.array(Id).default([]),
  })
  .strict();

/**
 * The repositories of a run that a person owns (R-7; platform ADR 0015, decision 4; Sand S7 `policy.repositories`).
 * Sand lets such a run's sandbox use only these repositories, and refuses the session without the list.
 * - `input`: top-level fields of the input whose string value is a repository URL or key (for example `repoUrl`). A
 *   field that the input leaves out adds nothing.
 * - `fixed`: repository keys that every run of the persona gets (`owner/name`, `dev.azure.com/<org>/<project>/<repo>`,
 *   `<host>/<path>`).
 */
export const RunRepositories = z
  .object({
    input: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "must be the name of a top-level input field")).max(20).default([]),
    fixed: z.array(z.string().min(1).max(300)).max(20).default([]),
  })
  .strict();

/** Git through Sand's Git proxy: none, clone and fetch, or push to branches under `agent/<agent>/` only. */
export const GitCapability = z.enum(["none", "read", "push-branch"]);
/** Pull requests: no pull-request tool, draft pull requests only, or open pull requests. */
export const PullRequestCapability = z.enum(["none", "draft", "open"]);

/**
 * The capabilities (platform ADR 0013, "Capabilities"; R-15): named levers, enforced outside the model. On the agent
 * they are the most that any of its run personas may have; on a run persona they are what its runs get. Each level
 * only narrows. Default: `git: read`, `pullRequest: none`.
 */
export const Capabilities = z
  .object({
    git: GitCapability.default("read"),
    pullRequest: PullRequestCapability.default("none"),
  })
  .strict();
export type Capabilities = z.infer<typeof Capabilities>;
export const DEFAULT_CAPABILITIES: Capabilities = { git: "read", pullRequest: "none" };

/**
 * A run persona: the definition of a typed run (platform ADR 0013, decisions 1 and 3, amendment 5). A run is an
 * agent runtime with a restricted input and a restricted output: the persona declares both schemas. The agent gives
 * the identity, the Git policy and the model login; a run persona can only narrow them. The first run persona is
 * the default.
 */
export const RunPersona = z
  .object({
    id: Id,
    description: z.string().min(1),
    /** A JSON Schema file of the input (an object; the subset of docs/runs.md). Agent Plane checks each input. */
    input: AgentFile,
    /** A JSON Schema file of the output (an object with properties; the subset of docs/runs.md). */
    output: AgentFile,
    /** A preamble for the session instructions. */
    instructions: AgentFile.optional(),
    /** Skill files (for example `SKILL.md`), reviewed with the persona. They go into the session instructions. */
    skills: z.array(AgentFile).default([]),
    tools: RunTools.default({ shell: true, web: true, mcp: [] }),
    /** Git and pull requests of its runs: at most the agent's `capabilities`. Sand enforces them (session policy). */
    capabilities: Capabilities.default(DEFAULT_CAPABILITIES),
    /** The repositories of a run that a person owns (R-7, Sand S7). Not set: such a run is refused, unless `git: none`. */
    repositories: RunRepositories.optional(),
    limits: RunLimits.default({ timeoutSeconds: 900, hints: 3 }),
    /** The default model. Not set: the default of the deployment (AGENTPLANE_SAND_MODEL), else Sand's. */
    model: ModelRef.optional(),
    /** More models that a caller may ask for (`model` of a run). */
    models: z.array(ModelRef).default([]),
  })
  .strict();

/** The identities of the agent in one environment (dev, prod, ...). */
export const Environment = z
  .object({
    /** The client ID of the Entra agent identity (Sand's agent identity). */
    entraAgentId: Guid,
    /** The name of the identity in Sand's settings (`SAND_IDENTITIES`). Default: `<agent id>-<environment>`. */
    sandIdentity: Id.optional(),
    /** The name of the GitHub App credential in Sand and Switchboard (ADR 0005). */
    githubApp: Id.optional(),
    /** The app ID of the Teams SDK bot. */
    teamsBot: Guid.optional(),
    /** The pools where the agent can run in this environment. */
    pools: z.array(Id).min(1, "must name at least one pool"),
    /**
     * The agent identity is also a service in an invoke list (one managed identity for both), and Sand refuses its
     * sandboxes a token for Agent Plane's audience (Sand's audience deny list of the identity). Without it,
     * `agentplane check` refuses such an identity (docs/runs.md, "One identity for an agent and a service").
     */
    sandDeniesAgentPlaneAudience: z.boolean().optional(),
  })
  .strict();

/** An Orchestra project key (Orchestra docs/design/project-agents.md §4). */
export const ProjectKey = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/, "must be an Orchestra project key: lower case letters, digits and '-', starting with a letter (2 to 40 characters)");

/**
 * One Orchestra project that the agent works on (Orchestra docs/design/project-agents.md §3). The link is active only
 * when a project owner also picks the agent in Orchestra. `lead` and `worker` name conversation personas of the agent;
 * an agent with no personas leaves both out (its agent-level instructions apply).
 */
export const OrchestraProject = z
  .object({
    project: ProjectKey,
    /** The persona of a lead thread. */
    lead: Id.optional(),
    /** The persona of workers, dispatched items and the agent's own runs. */
    worker: Id.optional(),
  })
  .strict();

/** The most Orchestra projects that one agent names. */
export const MAX_ORCHESTRA_PROJECTS = 50;

export const Orchestra = z
  .object({
    projects: z.array(OrchestraProject).max(MAX_ORCHESTRA_PROJECTS, `at most ${MAX_ORCHESTRA_PROJECTS} projects`).default([]),
  })
  .strict();

export const AgentDefinition = z
  .object({
    id: Id,
    displayName: z.string().min(1),
    /** One or two sentences. Shown in the directory and as the description of the agent's tool. */
    description: z.string().min(1),
    team: Id,
    /** Accountable people. They approve elevations and break-glass access. */
    sponsors: z.array(Guid).min(1, "must have at least one sponsor"),
    /** May change the definition and use the dev environment. Sponsors are maintainers too. */
    maintainers: Principals.default({ groups: [], users: [] }),
    /** May talk to the agent and read its team conversations, and start its runs. */
    invoke: Invokers,
    /** The default visibility of a new conversation. There is no unrecorded level (ADR 0006). */
    visibility: z.enum(["team", "private"]).default("team"),
    environments: z.record(Id, Environment),
    personas: z.array(Persona).default([]),
    /** The most Git and pull-request capability that any run persona of the agent may have. A sponsor approves it. */
    capabilities: Capabilities.default(DEFAULT_CAPABILITIES),
    /** Typed runs (docs/runs.md). An agent with no run persona cannot run. */
    runPersonas: z.array(RunPersona).default([]),
    grants: z.array(Grant).default([]),
    elevations: z.array(Elevation).default([]),
    /** Agent-to-agent edges. An edge is valid only when both agents declare it. */
    a2a: z
      .object({
        mayCall: z.array(Id).default([]),
        acceptsFrom: z.array(Id).default([]),
      })
      .strict()
      .default({ mayCall: [], acceptsFrom: [] }),
    /** The Orchestra projects that the agent works on (Orchestra docs/design/project-agents.md §3). Optional. */
    orchestra: Orchestra.optional(),
  })
  .strict();

/** A pool: a Sand backend with an owner and a placement policy (docs/agent-plane.md §6). */
export const Pool = z
  .object({
    id: Id,
    description: z.string().optional(),
    owner: z
      .object({
        kind: z.enum(["user", "team", "platform"]),
        id: z.string().min(1),
      })
      .strict(),
    /** True: Agent Plane can place agent identities here. Never true for a pool that one person owns. */
    hostsAgents: z.boolean(),
  })
  .strict();

export const PoolsFile = z.object({ pools: z.array(Pool) }).strict();

export type AgentDefinition = z.output<typeof AgentDefinition>;
export type Principals = z.output<typeof Principals>;
export type Persona = z.output<typeof Persona>;
export type RunPersona = z.output<typeof RunPersona>;
export type Pool = z.output<typeof Pool>;
export type OrchestraProject = z.output<typeof OrchestraProject>;
export type Tier = z.output<typeof Tier>;
