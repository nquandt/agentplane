/**
 * The checks across the files of a registry (platform `docs/agent-plane.md` §3). Each file already passed its schema.
 */
import { existsSync } from "node:fs";
import { join, normalize, relative } from "node:path";
import type { Problem, Registry } from "./load.ts";
import { MAX_REPOSITORIES, narrowCapabilities, PULL_REQUEST_UPSTREAMS, repositoryKey, widens } from "../runs/policy.ts";

export function checkRegistry(registry: Registry): Problem[] {
  const problems: Problem[] = [];
  const error = (file: string, path: string, message: string) => problems.push({ severity: "error", file, path, message });
  const warning = (file: string, path: string, message: string) => problems.push({ severity: "warning", file, path, message });

  for (const [index, pool] of [...registry.pools.values()].entries()) {
    // Whoever controls the host controls the credentials (ADR 0006).
    if (pool.owner.kind === "user" && pool.hostsAgents) {
      error("pools.yaml", `pools[${index}].hostsAgents`, `the pool "${pool.id}" belongs to one person, thus it cannot host agent identities`);
    }
  }

  // One identity belongs to one agent (ADR 0006: an agent is a thing with an identity; ADR 0007: Agent Plane binds
  // each agent to its identities). Sand lets one host own an identity, and the owner of the work is agent:<identity>:
  // two agents with one identity share their sessions, tokens and grants. `agentplane agent new` refuses it too.
  const sandOwners = new Map<string, { agent: string; environment: string }>();
  const entraOwners = new Map<string, { agent: string; environment: string }>();
  for (const agent of registry.agents.values()) {
    const file = registry.files.get(agent.id)!;
    for (const [name, environment] of Object.entries(agent.environments)) {
      const identities: [Map<string, { agent: string; environment: string }>, string, string, string][] = [
        [sandOwners, environment.sandIdentity ?? `${agent.id}-${name}`, `environments.${name}.sandIdentity`, "Sand identity"],
        [entraOwners, environment.entraAgentId.toLowerCase(), `environments.${name}.entraAgentId`, "Entra agent ID"],
      ];
      for (const [owners, identity, path, label] of identities) {
        const owner = owners.get(identity);
        if (!owner) owners.set(identity, { agent: agent.id, environment: name });
        else if (owner.agent !== agent.id) {
          error(file, path, `the ${label} "${identity}" belongs to the agent "${owner.agent}" (${owner.environment}): one identity belongs to one agent; make a new identity for "${agent.id}"`);
        }
      }
    }
  }

  for (const agent of registry.agents.values()) {
    const file = registry.files.get(agent.id)!;

    if (agent.invoke.groups.length === 0 && agent.invoke.users.length === 0 && agent.invoke.services.length === 0) {
      error(file, "invoke", "the invoke list is empty: name at least one group, person or service who may use the agent");
    }
    if (agent.invoke.services.length > 0 && agent.runPersonas.length === 0) {
      warning(file, "invoke.services", "a service can only start runs, and the agent has no run personas");
    }
    if (Object.keys(agent.environments).length === 0) error(file, "environments", "the agent has no environment");

    const personas = new Set<string>();
    for (const [index, persona] of agent.personas.entries()) {
      if (personas.has(persona.id)) error(file, `personas[${index}].id`, `the persona "${persona.id}" is there two times`);
      personas.add(persona.id);
      if (persona.instructions) {
        const base = join(registry.root, "agents", agent.id);
        const target = normalize(join(base, persona.instructions));
        if (relative(base, target).startsWith("..")) {
          error(file, `personas[${index}].instructions`, `the path must be inside agents/${agent.id}/`);
        } else if (!existsSync(target)) {
          error(file, `personas[${index}].instructions`, `the file agents/${agent.id}/${persona.instructions} does not exist`);
        }
      }
    }

    const agentFile = (path: string, value: string) => {
      const base = join(registry.root, "agents", agent.id);
      const target = normalize(join(base, value));
      if (relative(base, target).startsWith("..")) error(file, path, `the path must be inside agents/${agent.id}/`);
      else if (!existsSync(target)) error(file, path, `the file agents/${agent.id}/${value} does not exist`);
    };
    const granted = new Set(agent.grants.map((grant) => grant.upstream));
    for (const [index, persona] of agent.runPersonas.entries()) {
      const at = `runPersonas[${index}]`;
      // One namespace: a caller names a persona, and the web lists both kinds.
      if (personas.has(persona.id)) error(file, `${at}.id`, `the persona "${persona.id}" is there two times`);
      personas.add(persona.id);
      agentFile(`${at}.input`, persona.input);
      agentFile(`${at}.output`, persona.output);
      if (persona.instructions) agentFile(`${at}.instructions`, persona.instructions);
      persona.skills.forEach((skill, n) => agentFile(`${at}.skills[${n}]`, skill));
      persona.tools.mcp.forEach((upstream, n) => {
        if (!granted.has(upstream)) error(file, `${at}.tools.mcp[${n}]`, `"${upstream}" is not in grants: a run persona can only narrow the agent`);
      });
      // Capabilities (platform ADR 0013, "Capabilities"): a persona only narrows the agent.
      for (const lever of widens(agent.capabilities, persona.capabilities)) {
        error(file, `${at}.capabilities.${lever}`, `"${persona.capabilities[lever]}" is more than the agent's capabilities.${lever} "${agent.capabilities[lever]}": a run persona can only narrow the agent`);
      }
      const pullRequest = narrowCapabilities(agent.capabilities, persona.capabilities).pullRequest;
      persona.tools.mcp.forEach((upstream, n) => {
        if (pullRequest === "none" && PULL_REQUEST_UPSTREAMS.includes(upstream)) {
          error(file, `${at}.tools.mcp[${n}]`, `"${upstream}" has pull-request tools, and the persona has pullRequest "none": give it capabilities.pullRequest "draft" or "open", or no "${upstream}"`);
        }
      });
      if (persona.capabilities.pullRequest !== "none" && persona.capabilities.git !== "push-branch") {
        warning(file, `${at}.capabilities`, `pullRequest "${persona.capabilities.pullRequest}" with git "${persona.capabilities.git}": the agent cannot push the branch of a pull request`);
      }
      // The repositories of a person's run (R-7, Sand S7): keys that Sand takes. The input fields: readRunPersonas.
      if (persona.repositories) {
        persona.repositories.fixed.forEach((entry, n) => {
          if (!repositoryKey(entry)) error(file, `${at}.repositories.fixed[${n}]`, `"${entry}" is not a repository key (owner/name, dev.azure.com/<org>/<project>/<repo> or <host>/<path>)`);
        });
        if (persona.repositories.fixed.length + persona.repositories.input.length > MAX_REPOSITORIES) {
          error(file, `${at}.repositories`, `at most ${MAX_REPOSITORIES} repositories in all (Sand's limit of a session policy)`);
        }
      }
      if (!persona.tools.shell || !persona.tools.web) {
        warning(file, `${at}.tools`, "Sand has no tool profile yet (S4): shell and web set to false are instructions only");
      }
      if (persona.model && persona.models.includes(persona.model)) {
        warning(file, `${at}.models`, `"${persona.model}" is the default model already`);
      }
    }

    for (const [name, environment] of Object.entries(agent.environments)) {
      // A sandbox can get tokens of its identity for other audiences. An agent identity that is also an invoking
      // service could call the run API from its sandbox, unless Sand refuses it that audience (docs/runs.md).
      if (!environment.sandDeniesAgentPlaneAudience) {
        for (const other of registry.agents.values()) {
          if (other.invoke.services.includes(environment.entraAgentId)) {
            error(
              file,
              `environments.${name}.entraAgentId`,
              `the agent identity is also a service in the invoke list of "${other.id}": its sandboxes could start runs as that service. Use another identity, or set sandDeniesAgentPlaneAudience: true once Sand refuses this identity a token for Agent Plane's audience`,
            );
          }
        }
      }
      for (const [index, poolId] of environment.pools.entries()) {
        const pool = registry.pools.get(poolId);
        const path = `environments.${name}.pools[${index}]`;
        if (!pool) error(file, path, `the pool "${poolId}" is not in pools.yaml`);
        else if (!pool.hostsAgents) error(file, path, `the pool "${poolId}" does not host agent identities`);
      }
    }

    const grants = new Set(agent.grants.map((grant) => grant.upstream));
    for (const [index, elevation] of agent.elevations.entries()) {
      if (!grants.has(elevation.upstream)) {
        error(file, `elevations[${index}].upstream`, `"${elevation.upstream}" is not in grants: declare the grant first`);
      }
      if (!agent.sponsors.includes(elevation.approvedBy)) {
        error(file, `elevations[${index}].approvedBy`, "a sponsor of the agent must approve an elevation");
      }
    }

    for (const [index, target] of agent.a2a.mayCall.entries()) {
      const path = `a2a.mayCall[${index}]`;
      const other = registry.agents.get(target);
      if (target === agent.id) error(file, path, "an agent cannot call itself");
      else if (!other) error(file, path, `there is no agent "${target}"`);
      else if (!other.a2a.acceptsFrom.includes(agent.id)) {
        error(file, path, `"${target}" does not accept calls from "${agent.id}": add "${agent.id}" to a2a.acceptsFrom of ${registry.files.get(target)}`);
      }
    }
    for (const [index, source] of agent.a2a.acceptsFrom.entries()) {
      const path = `a2a.acceptsFrom[${index}]`;
      const other = registry.agents.get(source);
      if (source === agent.id) error(file, path, "an agent cannot call itself");
      else if (!other) error(file, path, `there is no agent "${source}"`);
      else if (!other.a2a.mayCall.includes(agent.id)) {
        warning(file, path, `"${source}" does not declare a call to "${agent.id}" (a2a.mayCall), thus this entry has no effect`);
      }
    }

    // The Orchestra link (Orchestra docs/design/project-agents.md §3): the project key cannot be checked here (the
    // link waits until the project exists); the personas can.
    const projects = new Set<string>();
    const conversationPersonas = new Set(agent.personas.map((persona) => persona.id));
    for (const [index, link] of (agent.orchestra?.projects ?? []).entries()) {
      const at = `orchestra.projects[${index}]`;
      if (projects.has(link.project)) error(file, `${at}.project`, `the project "${link.project}" is there two times`);
      projects.add(link.project);
      for (const role of ["lead", "worker"] as const) {
        const persona = link[role];
        if (agent.personas.length === 0) {
          if (persona !== undefined) error(file, `${at}.${role}`, `the agent has no conversation personas: leave ${role} out (the agent's own instructions apply)`);
        } else if (persona === undefined) {
          error(file, `${at}.${role}`, `name the ${role} persona: one of the agent's conversation personas (${[...conversationPersonas].join(", ")})`);
        } else if (!conversationPersonas.has(persona)) {
          error(file, `${at}.${role}`, `there is no conversation persona "${persona}" (${[...conversationPersonas].join(", ")})`);
        }
      }
    }
  }
  return problems;
}
