import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { agentCommand, parseNewAgentArgs, sandIdentityEntry, type NewAgentInput } from "../src/onboard.ts";
import { instructionsKey } from "../src/registry/instructions.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { agentYaml, entraAgentIdOf, POOLS, registryDir } from "./helpers.ts";

const SPONSOR = "00000000-0000-0000-0000-00000000a001";
const GROUP = "00000000-0000-0000-0000-00000000b002";
const CLIENT = "00000000-0000-0000-0000-00000000c009";

const base = (root: string, ...extra: string[]) => [
  "new", "docs", "--registry", root, "--description", "Answers questions about the docs.", "--team", "platform",
  "--sponsor", SPONSOR, "--invoke-group", GROUP, ...extra,
];

describe("agentplane agent new", () => {
  test("bad input is a usage error", () => {
    const root = registryDir({ "pools.yaml": POOLS });
    expect(agentCommand(["new", "Docs", "--registry", root]).code).toBe(2);
    const missing = parseNewAgentArgs(["docs"]);
    expect(missing).toContain("--description is required");
    expect(missing).toContain("--sponsor is required");
    expect(missing).toContain("--invoke-group or --invoke-user is required");
    expect(parseNewAgentArgs(base(root, "--grant", "github").slice(1))).toContain('--grant "github" must be');
    expect(parseNewAgentArgs(base(root, "--sponsor", "nobody").slice(1))).toContain('--sponsor "nobody" must be a GUID');
    expect(agentCommand(["new", "--help"]).code).toBe(0);
    expect(agentCommand(["remove"]).code).toBe(2);
  });

  test("with no Entra agent ID it writes nothing and prints how to make the identity", () => {
    const root = registryDir({ "pools.yaml": POOLS });
    const result = agentCommand(base(root, "--tenant", "00000000-0000-0000-0000-0000000000aa"));
    expect(result.code).toBe(0);
    expect(result.written).toEqual([]);
    expect(existsSync(join(root, "agents", "docs.yaml"))).toBe(false);
    expect(result.out).toContain("bun scripts/setup-identities.ts --tenant 00000000-0000-0000-0000-0000000000aa --blueprint sand-agents-dev --blueprint-key dev");
    expect(result.out).toContain("--identity docs-dev");
    expect(result.out).toContain("sand admin agent-login docs-dev github-copilot");
    expect(result.out).toContain('entraAgentId: "<client ID of the agent identity>"');
  });

  test("each printed workflow run names a tag ref (the environment poc accepts only tag refs)", () => {
    const root = registryDir({ "pools.yaml": POOLS });
    const { out } = agentCommand(base(root));
    const runs = out.split("\n").filter((line) => line.includes("gh workflow run"));
    expect(runs.length).toBe(2);
    for (const line of runs) expect(line).toMatch(/ --ref v<[^>]+>/);
    expect(out).toContain("gh workflow run release.yml --repo nquandt/switchboard --ref v<version> -f tag=v<version>");
    expect(out).toContain("gh workflow run deploy-poc.yml --repo nquandt/sand --ref v<Sand version, GET /v1/version> -f release=false");
  });

  test("with the Entra agent ID it writes a definition and a persona that the registry accepts", () => {
    const root = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a") });
    const result = agentCommand(base(root, "--entra-agent-id", CLIENT.toUpperCase(), "--grant", "github:write", "--grant", "ado:read", "--github-app", "sand-agents-dev"));
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.written).toEqual(["agents/docs.yaml", "agents/docs/personas/default.md"]);
    const { registry, problems } = loadRegistry(root);
    expect(problems).toEqual([]);
    const agent = registry.agents.get("docs")!;
    expect(agent.displayName).toBe("Docs");
    expect(agent.environments.dev).toEqual({ entraAgentId: CLIENT, sandIdentity: "docs-dev", githubApp: "sand-agents-dev", pools: ["shared"] });
    expect(agent.grants).toEqual([{ upstream: "github", maxTier: "write" }, { upstream: "ado", maxTier: "read" }]);
    expect(agent.invoke.groups).toEqual([GROUP]);
    expect(registry.instructions.get(instructionsKey("docs", "default"))).toContain("`github__*`");
    expect(result.out).toContain('"clientId": "00000000-0000-0000-0000-00000000c009"');
    expect(result.out).toContain('add "docs-dev" to agentHost.identities');
    expect(result.out).toContain('{"match":{"owner":"agent:docs-dev","interface":"sand"},"upstreams":["github"],"maxTier":"write"}');
    expect(result.out).toContain("git add agents/docs.yaml agents/docs/personas/default.md");
    // A second run refuses: the agent is there.
    expect(agentCommand(base(root, "--entra-agent-id", CLIENT)).code).toBe(1);
  });

  test("a dry run checks and writes nothing", () => {
    const root = registryDir({ "pools.yaml": POOLS });
    const result = agentCommand(base(root, "--entra-agent-id", CLIENT, "--dry-run"));
    expect(result.code).toBe(0);
    expect(result.written).toEqual([]);
    expect(result.out).toContain("Dry run: nothing written.");
    expect(existsSync(join(root, "agents"))).toBe(false);
  });

  test("an identity of another agent is refused", () => {
    const root = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a") });
    const sameSand = agentCommand(base(root, "--entra-agent-id", CLIENT, "--sand-identity", "a-dev"));
    expect(sameSand.code).toBe(1);
    expect(sameSand.err).toContain('the Sand identity "a-dev" belongs to the agent "a"');
    const sameEntra = agentCommand(base(root, "--entra-agent-id", entraAgentIdOf("a").toUpperCase()));
    expect(sameEntra.code).toBe(1);
    expect(sameEntra.err).toContain("belongs to the agent \"a\"");
  });

  test("a definition that the registry refuses is not written", () => {
    const pools = `pools:\n  - { id: shared, owner: { kind: platform, id: platform }, hostsAgents: true }\n  - { id: mine, owner: { kind: platform, id: platform }, hostsAgents: false }\n`;
    const root = registryDir({ "pools.yaml": pools });
    const ambiguous = agentCommand(base(root, "--entra-agent-id", CLIENT, "--pool", "mine"));
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.err).toContain('the pool "mine" does not host agent identities');
    expect(existsSync(join(root, "agents", "docs.yaml"))).toBe(false);
    expect(existsSync(join(root, "agents", "docs"))).toBe(false);
  });

  test("with two pools that host agents, --pool is needed", () => {
    const pools = `pools:\n  - { id: one, owner: { kind: platform, id: platform }, hostsAgents: true }\n  - { id: two, owner: { kind: platform, id: platform }, hostsAgents: true }\n`;
    const root = registryDir({ "pools.yaml": pools });
    const result = agentCommand(base(root, "--entra-agent-id", CLIENT));
    expect(result.code).toBe(1);
    expect(result.err).toContain("give --pool");
    expect(agentCommand(base(root, "--entra-agent-id", CLIENT, "--pool", "two")).code).toBe(0);
    expect(readFileSync(join(root, "agents", "docs.yaml"), "utf8")).toContain("pools: [two]");
  });

  test("a registry with errors is refused before anything", () => {
    const root = registryDir({ "agents/a.yaml": agentYaml("a") });
    const result = agentCommand(base(root, "--entra-agent-id", CLIENT));
    expect(result.code).toBe(1);
    expect(result.err).toContain("the registry has errors already");
  });

  test("the Sand entry is cloud only, with a Git policy for --git-repo", () => {
    const input = parseNewAgentArgs(base(".", "--entra-agent-id", CLIENT, "--grant", "github:write", "--git-repo", "o/r", "--github-app", "team-a").slice(1)) as NewAgentInput;
    expect(sandIdentityEntry(input)).toEqual({
      name: "docs-dev",
      blueprint: "dev",
      clientId: CLIENT,
      users: [SPONSOR],
      local: false,
      git: { "github.com": [{ repositories: ["o/r"], access: "write", app: "team-a" }] },
    });
  });
});
