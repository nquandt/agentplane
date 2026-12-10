/**
 * The policy of a run's Sand session (platform ADR 0013, "Capabilities"; R-15; sand docs/agent-host.md section 14,
 * docs/git.md "The policy of a session"). The capabilities are narrowed level by level, from the strongest:
 *
 *   1. the platform guard (Sand: the repository list of the deployment, the protected branches),
 *   2. the Git policy of the agent's Sand identity (Sand: `SAND_IDENTITIES`),
 *   3. the agent definition (`capabilities` of the agent),
 *   4. the run persona (`capabilities` of the persona),
 *   5. a profile (a person-owned run: not built).
 *
 * Levels 1 and 2 are Sand's: Agent Plane does not see them, and Sand applies them on top of the session's policy (a
 * policy only narrows). Agent Plane narrows 3 and 4 here and sends the result with each run's session, always.
 */
import type { Capabilities } from "../registry/schema.ts";

const GIT_ORDER = ["none", "read", "push-branch"] as const;
const PULL_REQUEST_ORDER = ["none", "draft", "open"] as const;

/** Sand's `policy` of a session create call. */
export interface SessionPolicy {
  git: "none" | "read" | "push-branch";
  /** Only with `push-branch`: `agent/<agent>/`. */
  branchPrefix?: string;
  pullRequest: "none" | "draft" | "open";
}

/** The narrowest of each lever over the levels (strongest first). */
export function narrowCapabilities(...levels: Capabilities[]): Capabilities {
  const git = Math.min(...levels.map((level) => GIT_ORDER.indexOf(level.git)));
  const pullRequest = Math.min(...levels.map((level) => PULL_REQUEST_ORDER.indexOf(level.pullRequest)));
  return { git: GIT_ORDER[git]!, pullRequest: PULL_REQUEST_ORDER[pullRequest]! };
}

/** Is `wanted` more than `most` on a lever? Returns the levers that widen. */
export function widens(most: Capabilities, wanted: Capabilities): ("git" | "pullRequest")[] {
  const out: ("git" | "pullRequest")[] = [];
  if (GIT_ORDER.indexOf(wanted.git) > GIT_ORDER.indexOf(most.git)) out.push("git");
  if (PULL_REQUEST_ORDER.indexOf(wanted.pullRequest) > PULL_REQUEST_ORDER.indexOf(most.pullRequest)) out.push("pullRequest");
  return out;
}

/** The branch prefix of an agent's pushes: `agent/<agent>/`. */
export const branchPrefix = (agentId: string) => `agent/${agentId}/`;

/** The session policy of a run of this agent with these capabilities. */
export function sessionPolicy(agentId: string, capabilities: Capabilities): SessionPolicy {
  return {
    git: capabilities.git,
    ...(capabilities.git === "push-branch" ? { branchPrefix: branchPrefix(agentId) } : {}),
    pullRequest: capabilities.pullRequest,
  };
}

/**
 * The upstreams whose MCP tools open or change pull requests (Switchboard `github__*`, `azure-devops__*`, ...). Sand
 * refuses pull-request tools by known names only, so a persona with `pullRequest: none` gets none of these servers.
 */
export const PULL_REQUEST_UPSTREAMS: readonly string[] = ["github", "azure-devops", "ado", "gitlab", "bitbucket"];
