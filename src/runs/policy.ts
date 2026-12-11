/**
 * The policy of a run's Sand session (platform ADR 0013, "Capabilities"; ADR 0015, decision 4; R-15; sand
 * docs/agent-host.md sections 14 and 15, docs/git.md "The policy of a session"). The capabilities are narrowed level
 * by level, from the strongest:
 *
 *   1. the platform guard (Sand: the repository list of the deployment, the protected branches),
 *   2. the credential (Sand: the Git policy of the agent's Sand identity, or the person's own Git login),
 *   3. the grant of the person to the origin service (Sand),
 *   4. the agent definition (`capabilities` of the agent),
 *   5. the run persona (`capabilities` and `repositories` of the persona),
 *   6. the run (the repositories that the input names).
 *
 * Levels 1 to 3 are Sand's: Agent Plane does not see them, and Sand applies them on top of the session's policy (a
 * policy only narrows). Agent Plane narrows 4 to 6 here and sends the result with each run's session, always. A run
 * that a person owns (R-7) also sends `repositories` (S7): Sand refuses such a session without it.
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
  /** S7: the only repositories that the sandbox may clone, fetch and push (Sand's repository keys). */
  repositories?: string[];
}

/** Sand's most repositories of one session policy (`MAX_POLICY_REPOSITORIES`). */
export const MAX_REPOSITORIES = 20;

const KEY_PART = /^[A-Za-z0-9._~-]+$/;
const AZURE_PART = /^[A-Za-z0-9._~-]+(?: [A-Za-z0-9._~-]+)*$/;

/**
 * The Sand repository key (sand `@sand/repo-key`, docs/git.md) of a repository URL or key, or null when the text names
 * no one repository: `owner/name` for GitHub, `dev.azure.com/<org>/<project>/<repo>` for Azure DevOps, `<host>/<path>`
 * for another host. Takes `https://`, `http://`, `ssh://` and `git@host:path` URLs, and keys; a user name or password
 * in a URL is dropped. Sand checks the keys again.
 */
export function repositoryKey(text: string): string | null {
  const value = text.trim();
  if (!value || value.length > 2000) return null;
  let host: string;
  let path: string;
  const short = /^[^@/\s]+@([^:/\s]+):(?!\/)(.+)$/.exec(value);
  if (/^(https?|ssh|git):\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    host = url.hostname;
    path = url.pathname;
  } else if (short) {
    host = short[1]!;
    path = short[2]!;
  } else if (value.includes("://") || !value.includes("/")) {
    return null;
  } else {
    // A key: `owner/name` is GitHub's, else the first part is the host.
    const twoParts = value.split("/").length === 2;
    host = twoParts ? "github.com" : value.slice(0, value.indexOf("/"));
    path = twoParts ? value : value.slice(value.indexOf("/") + 1);
  }
  host = host.toLowerCase();
  let parts: string[];
  try {
    parts = path.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
  } catch {
    return null;
  }
  if (parts.length > 0) parts[parts.length - 1] = parts.at(-1)!.replace(/\.git$/i, "");
  if (host === "github.com" || host === "www.github.com") {
    return parts.length === 2 && parts.every((part) => KEY_PART.test(part) && part !== "." && part !== "..") ? parts.join("/") : null;
  }
  if (host === "dev.azure.com" || host.endsWith(".visualstudio.com")) {
    const organization = host === "dev.azure.com" ? parts.shift() : host.slice(0, -".visualstudio.com".length);
    if (host !== "dev.azure.com" && parts[0]?.toLowerCase() === "defaultcollection") parts.shift();
    const git = parts.indexOf("_git");
    // [<project>/]_git/<repo> (no project: the project has the name of the repository), or the key's <project>/<repo>.
    const [project, repo] = git < 0 ? parts : git <= 1 && parts.length === git + 2 ? [git === 1 ? parts[0] : parts[git + 1], parts[git + 1]] : [];
    if (git < 0 && parts.length !== 2) return null;
    const all = [organization, project, repo];
    return all.every((part) => part !== undefined && AZURE_PART.test(part)) ? `dev.azure.com/${all.join("/")}` : null;
  }
  if (!/^[a-z0-9.-]+$/.test(host) || parts.length < 2 || parts.length > 8) return null;
  return parts.every((part) => KEY_PART.test(part) && part !== "." && part !== "..") ? `${host}/${parts.join("/")}` : null;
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

/** The session policy of a run of this agent with these capabilities, and the run's repositories (S7) when it has them. */
export function sessionPolicy(agentId: string, capabilities: Capabilities, repositories?: string[] | null): SessionPolicy {
  return {
    git: capabilities.git,
    ...(capabilities.git === "push-branch" ? { branchPrefix: branchPrefix(agentId) } : {}),
    pullRequest: capabilities.pullRequest,
    ...(repositories ? { repositories } : {}),
  };
}

/**
 * The upstreams whose MCP tools open or change pull requests (Switchboard `github__*`, `azure-devops__*`, ...). Sand
 * refuses pull-request tools by known names only, so a persona with `pullRequest: none` gets none of these servers.
 */
export const PULL_REQUEST_UPSTREAMS: readonly string[] = ["github", "azure-devops", "ado", "gitlab", "bitbucket"];
