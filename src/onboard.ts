/**
 * `agentplane agent new <id>`: scaffold a new agent in a registry and print the steps that a person must do
 * (platform docs/agent-onboarding.md).
 *
 * The command writes only into the registry folder: `agents/<id>.yaml` and the persona file. It never makes an Entra
 * object, a model login or a change to Sand, Switchboard or Agent Plane. It prints the commands for those steps.
 *
 * With no `--entra-agent-id`, the agent identity does not exist yet: the command writes nothing and prints how to make
 * the identity. Run it again with the client ID of the identity.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { formatProblem, hasErrors, loadRegistry, type Problem } from "./registry/load.ts";
import { Guid, Id, Tier } from "./registry/schema.ts";

/** The values of the POC (platform docs/releases.md). Flags change them. */
export const POC = {
  /** The Entra Agent ID blueprint of the environment `dev` (Sand's identities file key `dev`). */
  blueprint: (environment: string) => `sand-agents-${environment}`,
  sandRepo: "nquandt/sand",
  switchboardRepo: "nquandt/switchboard",
  agentsRepo: "nquandt/agents",
  /** The `name` of Agent Plane's entry in Sand's `services` (SAND_SERVICES). */
  sandHostName: "agentplane",
  modelProvider: "github-copilot",
};

export interface NewAgentInput {
  id: string;
  registry: string;
  displayName: string;
  description: string;
  team: string;
  sponsors: string[];
  invokeGroups: string[];
  invokeUsers: string[];
  maintainerGroups: string[];
  maintainerUsers: string[];
  visibility: "team" | "private";
  environment: string;
  entraAgentId?: string;
  sandIdentity: string;
  githubApp?: string;
  pools: string[];
  persona: { id: string; description: string };
  grants: { upstream: string; maxTier: "read" | "write" | "destructive" }[];
  gitRepos: string[];
  tenant?: string;
  blueprint: string;
  blueprintKey: string;
  dryRun: boolean;
}

export interface NewAgentResult {
  /** 0: done; 1: the registry would have errors, or a check failed; 2: bad usage. */
  code: number;
  /** The text for stdout: the files and the remaining steps. */
  out: string;
  /** The text for stderr: errors and problems. */
  err: string;
  /** The files written, relative to the registry. Empty with --dry-run or with no --entra-agent-id. */
  written: string[];
}

export const USAGE = `usage: agentplane agent new <id> --description <text> --team <id> --sponsor <object ID>
         (--invoke-group <group ID> | --invoke-user <object ID>) [options]

Scaffold agents/<id>.yaml and its persona in a registry, check the registry, and print the steps that a person
must do (Entra, Sand, Switchboard, the pull request). It never makes an identity or changes a deployment.

  --registry <dir>            the registry folder (default: .)
  --display-name <text>       default: from the ID
  --description <text>        one or two sentences (required)
  --team <id>                 (required)
  --sponsor <object ID>       an accountable person; repeat for more (at least one)
  --invoke-group <group ID>   may talk to the agent; repeat. --invoke-user <object ID> for a person
  --maintainer-group <ID>     may change the definition; repeat. --maintainer-user <object ID> for a person
  --visibility team|private   default: team
  --env <name>                the environment (default: dev)
  --entra-agent-id <ID>       the client ID of the agent identity. Without it nothing is written: the output says
                              how to make the identity
  --sand-identity <name>      the identity name in Sand (default: <id>-<env>)
  --github-app <name>         the GitHub App credential (ADR 0005), for example sand-agents-dev
  --pool <id>                 repeat; default: the one pool in pools.yaml that hosts agents
  --persona <id>              default: default. --persona-description <text>
  --grant <upstream>:<tier>   repeat, for example github:write or ado:read (tier read|write|destructive)
  --git-repo <owner/name>     a repository for the identity's Git policy in Sand; repeat
  --tenant <tenant ID>        for the printed commands
  --blueprint <name>          the Entra Agent ID blueprint (default: sand-agents-<env>)
  --blueprint-key <name>      its key in Sand's identities file (default: <env>)
  --dry-run                   write nothing; print the definition and the steps`;

/** Parse the arguments after `agent new`. A string is a usage error. */
export function parseNewAgentArgs(args: string[]): NewAgentInput | string {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        registry: { type: "string", default: "." },
        "display-name": { type: "string" },
        description: { type: "string" },
        team: { type: "string" },
        sponsor: { type: "string", multiple: true, default: [] },
        "invoke-group": { type: "string", multiple: true, default: [] },
        "invoke-user": { type: "string", multiple: true, default: [] },
        "maintainer-group": { type: "string", multiple: true, default: [] },
        "maintainer-user": { type: "string", multiple: true, default: [] },
        visibility: { type: "string", default: "team" },
        env: { type: "string", default: "dev" },
        "entra-agent-id": { type: "string" },
        "sand-identity": { type: "string" },
        "github-app": { type: "string" },
        pool: { type: "string", multiple: true, default: [] },
        persona: { type: "string", default: "default" },
        "persona-description": { type: "string" },
        grant: { type: "string", multiple: true, default: [] },
        "git-repo": { type: "string", multiple: true, default: [] },
        tenant: { type: "string" },
        blueprint: { type: "string" },
        "blueprint-key": { type: "string" },
        "dry-run": { type: "boolean", default: false },
      },
    });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const { values: v, positionals } = parsed;
  if (positionals.length !== 1) return "give one agent ID";
  const id = positionals[0]!;
  const errors: string[] = [];
  const checkId = (what: string, value: string) => {
    if (!Id.safeParse(value).success) errors.push(`${what} "${value}" must be lower case letters, digits and '-', and start with a letter`);
  };
  const checkGuid = (what: string, value: string) => {
    if (!Guid.safeParse(value).success) errors.push(`${what} "${value}" must be a GUID`);
  };
  checkId("the agent ID", id);
  if (!v.description?.trim()) errors.push("--description is required");
  if (!v.team) errors.push("--team is required");
  else checkId("--team", v.team);
  if (v.sponsor.length === 0) errors.push("--sponsor is required");
  if (v["invoke-group"].length === 0 && v["invoke-user"].length === 0) errors.push("--invoke-group or --invoke-user is required");
  v.sponsor.forEach((value) => checkGuid("--sponsor", value));
  v["invoke-group"].forEach((value) => checkGuid("--invoke-group", value));
  v["invoke-user"].forEach((value) => checkGuid("--invoke-user", value));
  v["maintainer-group"].forEach((value) => checkGuid("--maintainer-group", value));
  v["maintainer-user"].forEach((value) => checkGuid("--maintainer-user", value));
  if (v.visibility !== "team" && v.visibility !== "private") errors.push("--visibility must be team or private");
  checkId("--env", v.env);
  if (v["entra-agent-id"] !== undefined) checkGuid("--entra-agent-id", v["entra-agent-id"]);
  if (v.tenant !== undefined) checkGuid("--tenant", v.tenant);
  const sandIdentity = v["sand-identity"] ?? `${id}-${v.env}`;
  checkId("--sand-identity", sandIdentity);
  if (v["github-app"] !== undefined) checkId("--github-app", v["github-app"]);
  v.pool.forEach((value) => checkId("--pool", value));
  checkId("--persona", v.persona);
  const blueprintKey = v["blueprint-key"] ?? v.env;
  checkId("--blueprint-key", blueprintKey);
  const grants: NewAgentInput["grants"] = [];
  for (const value of v.grant) {
    const [upstream = "", tier = "", ...rest] = value.split(":");
    if (rest.length || !Id.safeParse(upstream).success || !Tier.safeParse(tier).success) {
      errors.push(`--grant "${value}" must be <upstream>:<read|write|destructive>`);
    } else if (grants.some((grant) => grant.upstream === upstream)) {
      errors.push(`--grant: the upstream "${upstream}" is there two times`);
    } else grants.push({ upstream, maxTier: tier as NewAgentInput["grants"][number]["maxTier"] });
  }
  for (const repo of v["git-repo"]) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) errors.push(`--git-repo "${repo}" must be <owner>/<name>`);
  }
  if (errors.length) return errors.join("\n");

  const displayName = v["display-name"]?.trim() || id.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
  return {
    id,
    registry: v.registry,
    displayName,
    description: v.description!.trim(),
    team: v.team!,
    sponsors: lower(v.sponsor),
    invokeGroups: lower(v["invoke-group"]),
    invokeUsers: lower(v["invoke-user"]),
    maintainerGroups: lower(v["maintainer-group"]),
    maintainerUsers: lower(v["maintainer-user"]),
    visibility: v.visibility as "team" | "private",
    environment: v.env,
    entraAgentId: v["entra-agent-id"]?.toLowerCase(),
    sandIdentity,
    githubApp: v["github-app"],
    pools: v.pool,
    persona: { id: v.persona, description: v["persona-description"]?.trim() || `The default persona of ${displayName}.` },
    grants,
    gitRepos: v["git-repo"],
    tenant: v.tenant?.toLowerCase(),
    blueprint: v.blueprint ?? POC.blueprint(v.env),
    blueprintKey,
    dryRun: v["dry-run"],
  };
}

const lower = (values: string[]) => [...new Set(values.map((value) => value.toLowerCase()))];

/** A YAML scalar: JSON quoting is valid YAML. */
const q = (value: string) => JSON.stringify(value);
const list = (values: string[]) => `[${values.map(q).join(", ")}]`;

/** The definition file. The same layout as agents/agent-sandbox.yaml in nquandt/agents. */
export function definitionYaml(input: NewAgentInput, pools: string[]): string {
  const principals = (groups: string[], users: string[]) => {
    const parts = [];
    if (groups.length) parts.push(`groups: ${list(groups)}`);
    if (users.length) parts.push(`users: ${list(users)}`);
    return `{ ${parts.join(", ")} }`;
  };
  const lines = [
    `# Made with "agentplane agent new". The remaining steps: platform docs/agent-onboarding.md.`,
    `id: ${input.id}`,
    `displayName: ${q(input.displayName)}`,
    `description: ${q(input.description)}`,
    `team: ${input.team}`,
    `sponsors: ${list(input.sponsors)}`,
  ];
  if (input.maintainerGroups.length || input.maintainerUsers.length) lines.push(`maintainers: ${principals(input.maintainerGroups, input.maintainerUsers)}`);
  lines.push(
    `invoke: ${principals(input.invokeGroups, input.invokeUsers)}`,
    `visibility: ${input.visibility}`,
    `environments:`,
    `  ${input.environment}:`,
    `    entraAgentId: ${q(input.entraAgentId ?? "<client ID of the agent identity>")}`,
    `    sandIdentity: ${input.sandIdentity}`,
  );
  if (input.githubApp) lines.push(`    githubApp: ${input.githubApp}`);
  lines.push(
    `    pools: [${pools.join(", ")}]`,
    `personas:`,
    `  - id: ${input.persona.id}`,
    `    description: ${q(input.persona.description)}`,
    `    instructions: ${personaPath(input)}`,
  );
  lines.push(input.grants.length ? "grants:" : "grants: []");
  for (const grant of input.grants) lines.push(`  - { upstream: ${grant.upstream}, maxTier: ${grant.maxTier} }`);
  lines.push("elevations: []", "a2a:", "  mayCall: []", "  acceptsFrom: []", "");
  return lines.join("\n");
}

const PLACEHOLDER = "00000000-0000-0000-0000-000000000000";

const personaPath = (input: NewAgentInput) => `personas/${input.persona.id}.md`;

export function personaMarkdown(input: NewAgentInput): string {
  const tools = input.grants.map((grant) => `- Use the \`${grant.upstream}__*\` tools of the gateway (at most ${grant.maxTier}).`);
  return [
    `You are ${input.displayName}. ${input.description}`,
    "",
    "<!-- Write the persona's instructions here: what it does, how it works, and what it must not do. At most 32 KiB with the header. -->",
    "",
    ...tools,
    "- Say who asked for the work in each pull request or comment that you write.",
    "",
  ].join("\n");
}

/** The entry of Sand's identities file (SAND_IDENTITIES, sand docs/agent-identity.md "The settings"). */
export function sandIdentityEntry(input: NewAgentInput): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    name: input.sandIdentity,
    blueprint: input.blueprintKey,
    clientId: input.entraAgentId ?? "<client ID of the agent identity>",
    // A hosted identity is refused for a person (403 identity_hosted); users only satisfies the file format.
    users: input.sponsors.slice(0, 1),
    local: false,
  };
  if (input.gitRepos.length) {
    const write = input.grants.some((grant) => grant.upstream === "github" && grant.maxTier !== "read");
    const policy: Record<string, unknown> = { repositories: input.gitRepos, access: write ? "write" : "read" };
    if (input.githubApp) policy.app = input.githubApp;
    entry.git = { "github.com": [policy] };
  }
  return entry;
}

/** The text of the remaining steps (platform docs/agent-onboarding.md). */
export function remainingSteps(input: NewAgentInput, files: string[]): string {
  const tenant = input.tenant ?? "<tenant ID>";
  const sponsor = input.sponsors[0]!;
  const client = input.entraAgentId ?? "<client ID>";
  const owner = `agent:${input.sandIdentity}`;
  const out: string[] = [];
  const step = (title: string, who: string, kind: string) => out.push("", `## ${title}`, `Owner: ${who}. ${kind}`);

  step("1. Entra agent identity", "a person with the Entra role Agent ID Developer or Agent ID Administrator", "Manual: it needs the owner's approval.");
  if (input.entraAgentId) {
    out.push(`Done: ${input.sandIdentity} has the client ID ${input.entraAgentId}. Check it:`, `  az ad sp show --id ${input.entraAgentId} --query "{name:displayName, type:servicePrincipalType}"`);
  } else {
    out.push(
      `Make the agent identity ${input.sandIdentity} of the blueprint ${input.blueprint} (Sand's script; Microsoft Graph, no az command makes an`,
      "agent identity). In the sand repository, first with --dry-run, then without it:",
      `  az login --tenant ${tenant}`,
      `  bun scripts/setup-identities.ts --tenant ${tenant} --blueprint ${input.blueprint} --blueprint-key ${input.blueprintKey} \\`,
      `    --identity ${input.sandIdentity} --user ${sponsor} --sponsor ${sponsor} --out ~/.sand/identities-poc.json --dry-run`,
      "The script prints the client ID and writes the Sand entry of step 2a. Then run this command again with",
      "--entra-agent-id <client ID>.",
    );
  }
  out.push(
    "Optional, only for Azure work: an Azure role with a small scope (Owner or User Access Administrator at the scope):",
    `  az role assignment create --assignee-object-id <object ID of ${input.sandIdentity}> --assignee-principal-type ServicePrincipal --role <role> --scope <scope>`,
  );

  step("2. Sand", "the Sand operator", "Manual config, then an automated deploy.");
  out.push(
    "2a. The identities file (~/.sand/identities-poc.json, setup-identities --out writes it), in \"identities\":",
    indent(JSON.stringify(sandIdentityEntry(input), null, 2), "  "),
  );
  if (input.gitRepos.length === 0 && input.grants.some((grant) => grant.upstream === "github")) {
    out.push("  No --git-repo: the sandbox has no Git policy, thus it cannot clone or push through Sand's Git proxy.");
  }
  out.push(
    `2b. The profile (~/.sand/deploy-poc.json): add "${input.sandIdentity}" to agentHost.identities of the services entry "${POC.sandHostName}".`,
    "2c. The deploy secrets, and the deploy of the current Sand tag (the blueprint already trusts Sand's identity; a new",
    "    blueprint needs one deploy with --identities from a computer first, sand docs/deploy-github-actions.md):",
    `  gh secret set SAND_POC_IDENTITIES --env poc --repo ${POC.sandRepo} < ~/.sand/identities-poc.json`,
    `  gh secret set SAND_POC_PROFILE --env poc --repo ${POC.sandRepo} < ~/.sand/deploy-poc.json`,
    `  gh workflow run deploy-poc.yml --repo ${POC.sandRepo} --ref v<Sand version, GET /v1/version> -f release=false`,
    "2d. The model login of the agent owner (a device code: a person signs in with a service account, not their own):",
    `  sand admin agent-login ${input.sandIdentity} ${POC.modelProvider}`,
  );

  step("3. Switchboard", "the Switchboard admin (role Switchboard.Admin)", "Manual.");
  out.push(
    `3a. Optional for calls through Sand, required for direct calls: add { "name": "${input.sandIdentity}", "clientId": "${client}" } to the`,
    "    identities of the SWITCHBOARD_IDENTITIES secret (Sand's format), then deploy the current tag again. <version> is",
    "    Switchboard's version (its GET /v1/version). The environment poc accepts only a tag ref, thus --ref is necessary:",
    `  gh secret set SWITCHBOARD_IDENTITIES --env poc --repo ${POC.switchboardRepo} < <Switchboard identities file>`,
    `  gh workflow run release.yml --repo ${POC.switchboardRepo} --ref v<version> -f tag=v<version>`,
    `3b. Rules (admin area, Rules). A caller gets the union of its rules: the rules for "agent:*" already apply to ${owner}.`,
    "    A rule for this agent only adds; to give it less than other agents, the agent:* rules must change first.",
  );
  for (const grant of input.grants) {
    out.push(`  ${JSON.stringify({ match: { owner, interface: "sand" }, upstreams: [grant.upstream], maxTier: grant.maxTier })}`);
  }
  if (input.grants.some((grant) => grant.upstream === "github")) {
    out.push(
      `3c. GitHub: the github upstream's github-app credential names an installation for "agent:*" (${input.githubApp ?? "sand-agents-dev"}).` +
        (input.githubApp && input.githubApp !== "sand-agents-dev" ? ` Add an installation of ${input.githubApp} for "${owner}".` : " No change."),
    );
  }
  if (input.grants.some((grant) => grant.upstream === "ado")) {
    out.push(
      "3d. Azure DevOps: all agents share the managed identity switchboard-ado-id (Azure DevOps cannot add an agent identity).",
      "    Its Azure DevOps groups are the outer limit for every agent; only Switchboard rules tell agents apart. No change.",
    );
  }

  step("4. Agent Plane registry", "the agent's maintainers; review by CODEOWNERS", "Automated: this command writes the files; a person opens the pull request.");
  if (files.length) {
    out.push(
      `  git switch -c agent/${input.id}`,
      `  git add ${files.join(" ")}`,
      `  git commit -m "Add the agent ${input.id}"`,
      `  gh pr create --repo ${POC.agentsRepo} --title "Add the agent ${input.id}" --body "<what it does, who sponsors it>"`,
      `Add "/agents/${input.id}*  @<owner>" to .github/CODEOWNERS. Merge after steps 1 to 3: publish.yml publishes the registry and`,
      "restarts Agent Plane. Before that, a conversation with the agent fails (Sand does not host the identity).",
    );
  } else {
    out.push("  Nothing written yet (no --entra-agent-id, or --dry-run).");
  }

  step("5. Check", "the sponsor", "Manual.");
  out.push("  GET /v1/agents on Agent Plane lists the agent for a member of the invoke list; start a chat in the web app.");
  return out.join("\n").trimStart() + "\n";
}

const indent = (text: string, prefix: string) => text.split("\n").map((line) => prefix + line).join("\n");

/** Scaffold the agent. Writes files only with an Entra agent ID and without --dry-run, and only when the registry stays valid. */
export function newAgent(input: NewAgentInput): NewAgentResult {
  const err: string[] = [];
  const fail = (code: number) => ({ code, out: "", err: err.join("\n") + "\n", written: [] });
  const root = input.registry;
  const loaded = loadRegistry(root);
  if (hasErrors(loaded.problems)) {
    err.push(...loaded.problems.map(formatProblem), "agentplane: the registry has errors already; fix them first");
    return fail(1);
  }
  const { registry } = loaded;
  if (registry.agents.has(input.id) || existsSync(join(root, "agents", `${input.id}.yaml`)) || existsSync(join(root, "agents", input.id))) {
    err.push(`agentplane: the agent "${input.id}" is there already (agents/${input.id}.yaml or agents/${input.id}/)`);
    return fail(1);
  }
  // One agent identity belongs to one agent: Sand lets one host own an identity, and the identity is the agent.
  for (const other of registry.agents.values()) {
    for (const [name, environment] of Object.entries(other.environments)) {
      const identity = environment.sandIdentity ?? `${other.id}-${name}`;
      if (identity === input.sandIdentity) err.push(`agentplane: the Sand identity "${identity}" belongs to the agent "${other.id}" (${name})`);
      if (input.entraAgentId && environment.entraAgentId === input.entraAgentId) {
        err.push(`agentplane: the Entra agent ID ${input.entraAgentId} belongs to the agent "${other.id}" (${name})`);
      }
    }
  }
  let pools = input.pools;
  if (pools.length === 0) {
    const hosts = [...registry.pools.values()].filter((pool) => pool.hostsAgents);
    if (hosts.length !== 1) err.push(`agentplane: give --pool: pools.yaml has ${hosts.length} pools that host agents`);
    else pools = [hosts[0]!.id];
  }
  if (err.length) return fail(1);

  const definition = definitionYaml(input, pools);
  const persona = personaMarkdown(input);
  const files = [`agents/${input.id}.yaml`, `agents/${input.id}/${personaPath(input)}`];
  const write = Boolean(input.entraAgentId) && !input.dryRun;
  const out: string[] = [];

  // Check the new files with the whole registry, in a copy (pools file and agents/ only). With no Entra agent ID yet,
  // the copy has a placeholder GUID, so that the other fields are checked now.
  const check = mkdtempSync(join(tmpdir(), "agentplane-new-"));
  let problems: Problem[];
  try {
    for (const name of ["pools.yaml", "pools.yml", "pools.json", "agents"]) {
      if (existsSync(join(root, name))) cpSync(join(root, name), join(check, name), { recursive: true });
    }
    const checked = input.entraAgentId ? definition : definitionYaml({ ...input, entraAgentId: PLACEHOLDER }, pools);
    mkdirSync(join(check, "agents", input.id, "personas"), { recursive: true });
    writeFileSync(join(check, files[0]!), checked);
    writeFileSync(join(check, files[1]!), persona);
    problems = loadRegistry(check).problems;
  } finally {
    rmSync(check, { recursive: true, force: true });
  }
  if (hasErrors(problems)) {
    err.push(...problems.map(formatProblem), "agentplane: the new agent makes the registry fail; nothing is written");
    return fail(1);
  }
  for (const problem of problems) err.push(formatProblem(problem));
  if (write) {
    mkdirSync(join(root, "agents", input.id, "personas"), { recursive: true });
    writeFileSync(join(root, files[0]!), definition);
    writeFileSync(join(root, files[1]!), persona);
  }

  if (write) out.push(`Wrote ${files.join(" and ")}. The registry checks with no errors.`, "Write the persona's instructions in the persona file.");
  else {
    out.push(
      input.dryRun ? "Dry run: nothing written." : "Nothing written: the agent identity does not exist yet (no --entra-agent-id).",
      "",
      `# ${files[0]}`,
      definition,
      `# ${files[1]}`,
      persona,
    );
  }
  out.push("", remainingSteps(input, write ? files : []));
  return { code: 0, out: out.join("\n"), err: err.length ? err.join("\n") + "\n" : "", written: write ? files : [] };
}

/** `agentplane agent <command> ...`. */
export function agentCommand(args: string[]): NewAgentResult {
  const [command, ...rest] = args;
  if (command !== "new") return { code: 2, out: "", err: `${USAGE}\n`, written: [] };
  if (rest.includes("--help") || rest.includes("-h")) return { code: 0, out: `${USAGE}\n`, err: "", written: [] };
  const input = parseNewAgentArgs(rest);
  if (typeof input === "string") return { code: 2, out: "", err: `agentplane: ${input}\n\n${USAGE}\n`, written: [] };
  return newAgent(input);
}
