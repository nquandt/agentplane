import { describe, expect, test } from "bun:test";
import { gatewayToolsLine, instructionsKey, MAX_INSTRUCTIONS_BYTES } from "../src/registry/instructions.ts";
import { formatProblem, hasErrors, loadRegistry } from "../src/registry/load.ts";
import { agentYaml, EXAMPLE, entraAgentIdOf, POOLS, registryDir } from "./helpers.ts";

const messages = (root: string) => loadRegistry(root).problems.map(formatProblem);

describe("registry", () => {
  test("the example registry has no problems", () => {
    const { registry, problems } = loadRegistry(EXAMPLE);
    expect(problems).toEqual([]);
    expect([...registry.agents.keys()].sort()).toEqual(["footing", "lab", "payments", "platform"]);
    expect(registry.agents.get("lab")!.maintainers.groups).toHaveLength(1);
  });

  test("defaults are filled and GUIDs are lower case", () => {
    const root = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a").replace("a001", "A001") });
    const agent = loadRegistry(root).registry.agents.get("a")!;
    expect(agent.visibility).toBe("team");
    expect(agent.a2a).toEqual({ mayCall: [], acceptsFrom: [] });
    expect(agent.sponsors[0]).toBe("00000000-0000-0000-0000-00000000a001");
  });

  test("the ID must be the file name", () => {
    const root = registryDir({ "pools.yaml": POOLS, "agents/b.yaml": agentYaml("a") });
    expect(messages(root)).toContain('error: agents/b.yaml id: the ID "a" must be the file name ("b")');
  });

  test("an unknown field is an error", () => {
    const root = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a", "owner: someone\n") });
    expect(hasErrors(loadRegistry(root).problems)).toBe(true);
  });

  test("an empty invoke list is an error", () => {
    const text = agentYaml("a").replace('invoke: { groups: ["00000000-0000-0000-0000-00000000b002"] }', "invoke: {}");
    const root = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": text });
    expect(messages(root).some((m) => m.includes("the invoke list is empty"))).toBe(true);
  });

  test("a pool of one person cannot host agents", () => {
    const pools = `pools:\n  - { id: shared, owner: { kind: user, id: nick }, hostsAgents: true }\n`;
    const root = registryDir({ "pools.yaml": pools, "agents/a.yaml": agentYaml("a") });
    expect(messages(root).some((m) => m.includes("belongs to one person"))).toBe(true);
  });

  test("an agent cannot use a pool that does not host agents, or an unknown pool", () => {
    const pools = `pools:\n  - { id: shared, owner: { kind: platform, id: p }, hostsAgents: false }\n`;
    const root = registryDir({ "pools.yaml": pools, "agents/a.yaml": agentYaml("a").replace("pools: [shared]", "pools: [shared, nowhere]") });
    const found = messages(root);
    expect(found).toContain('error: agents/a.yaml environments.dev.pools[0]: the pool "shared" does not host agent identities');
    expect(found).toContain('error: agents/a.yaml environments.dev.pools[1]: the pool "nowhere" is not in pools.yaml');
  });

  test("one identity belongs to one agent: a second agent with the same Sand identity or Entra agent ID is an error", () => {
    const a = entraAgentIdOf("a");
    const shared = agentYaml("b").replace(`entraAgentId: "${entraAgentIdOf("b")}"`, `entraAgentId: "${a.toUpperCase()}", sandIdentity: a-dev`);
    expect(messages(registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a"), "agents/b.yaml": shared }))).toEqual([
      'error: agents/b.yaml environments.dev.sandIdentity: the Sand identity "a-dev" belongs to the agent "a" (dev): one identity belongs to one agent; make a new identity for "b"',
      `error: agents/b.yaml environments.dev.entraAgentId: the Entra agent ID "${a}" belongs to the agent "a" (dev): one identity belongs to one agent; make a new identity for "b"`,
    ]);
    // The default Sand identity is <agent>-<environment>: a sandIdentity "b-dev" on the agent "a" takes it from "b".
    const named = agentYaml("a").replace("pools: [shared] }", "pools: [shared], sandIdentity: b-dev }");
    expect(messages(registryDir({ "pools.yaml": POOLS, "agents/a.yaml": named, "agents/b.yaml": agentYaml("b") }))).toEqual([
      'error: agents/b.yaml environments.dev.sandIdentity: the Sand identity "b-dev" belongs to the agent "a" (dev): one identity belongs to one agent; make a new identity for "b"',
    ]);
    // One agent may use one identity in two environments.
    const env = `{ entraAgentId: "${entraAgentIdOf("a")}", sandIdentity: a-dev, pools: [shared] }`;
    const twice = agentYaml("a").replace(/  dev: .*\n/, `  dev: ${env}\n  prod: ${env}\n`);
    expect(twice).toContain("  prod: {");
    expect(messages(registryDir({ "pools.yaml": POOLS, "agents/a.yaml": twice }))).toEqual([]);
  });

  test("an A2A call needs both sides", () => {
    const root = registryDir({
      "pools.yaml": POOLS,
      "agents/a.yaml": agentYaml("a", "a2a: { mayCall: [b] }\n"),
      "agents/b.yaml": agentYaml("b"),
    });
    expect(messages(root).some((m) => m.startsWith("error: agents/a.yaml a2a.mayCall[0]") && m.includes("does not accept calls"))).toBe(true);
  });

  test("an accept with no matching call is a warning", () => {
    const root = registryDir({
      "pools.yaml": POOLS,
      "agents/a.yaml": agentYaml("a"),
      "agents/b.yaml": agentYaml("b", "a2a: { acceptsFrom: [a] }\n"),
    });
    const { problems } = loadRegistry(root);
    expect(hasErrors(problems)).toBe(false);
    expect(problems.map((p) => p.severity)).toEqual(["warning"]);
  });

  test("an elevation needs a declared grant and a sponsor's approval", () => {
    const extra = `elevations:\n  - { upstream: github, reason: "needs prod logs", approvedBy: "00000000-0000-0000-0000-00000000ffff" }\n`;
    const root = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a", extra) });
    const found = messages(root);
    expect(found.some((m) => m.includes('"github" is not in grants'))).toBe(true);
    expect(found.some((m) => m.includes("a sponsor of the agent must approve"))).toBe(true);
  });

  test("persona instructions must exist inside the agent's folder", () => {
    const extra = `personas:\n  - { id: r, description: d, instructions: ../../pools.yaml }\n  - { id: s, description: d, instructions: missing.md }\n`;
    const root = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a", extra) });
    const found = messages(root);
    expect(found.some((m) => m.includes("must be inside agents/a/"))).toBe(true);
    expect(found.some((m) => m.includes("agents/a/missing.md does not exist"))).toBe(true);
  });

  test("each persona has its instructions: the agent's header, then the persona file", () => {
    const { registry } = loadRegistry(EXAMPLE);
    const text = registry.instructions.get(instructionsKey("lab", "reviewer"))!;
    expect(text.startsWith('You are the agent "Lab" (lab) of Agent Plane.\nLab services.')).toBe(true);
    expect(text).toContain("Persona: reviewer. Reviews pull requests in the lab repositories.");
    expect(text).toContain("You review pull requests in the repositories of the lab team.");
    // A persona with no file has the header only.
    expect(registry.instructions.get(instructionsKey("lab", "researcher"))).toContain("Persona: researcher.");
  });

  test("an agent with no persona has the header only", () => {
    const root = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a") });
    const { registry, problems } = loadRegistry(root);
    expect(problems).toEqual([]);
    expect(registry.instructions.get(instructionsKey("a"))).toBe('You are the agent "a" (a) of Agent Plane.\nThe a agent.\n');
  });

  test("instructions over 32 KiB are an error", () => {
    const extra = `personas:\n  - { id: r, description: d, instructions: big.md }\n  - { id: s, description: d, instructions: ok.md }\n`;
    const root = registryDir({
      "pools.yaml": POOLS,
      "agents/a.yaml": agentYaml("a", extra),
      "agents/a/big.md": "x".repeat(MAX_INSTRUCTIONS_BYTES),
      "agents/a/ok.md": "x".repeat(MAX_INSTRUCTIONS_BYTES - 1000),
    });
    const found = messages(root);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^error: agents\/a.yaml personas\[0\]\.instructions: the instructions of the persona "r" are \d+ bytes with the header and the thread note; Sand takes at most 32768/);
  });

  test("a missing pools file is an error", () => {
    const root = registryDir({ "agents/a.yaml": agentYaml("a") });
    expect(messages(root)).toContain("error: pools.yaml: the registry has no pools file");
  });
});

test("the gateway tools line names each granted upstream once", () => {
  expect(gatewayToolsLine(["github", "ado"])).toBe(
    "Your gateway tools (`github__*`, `ado__*`) are MCP tools: call each one directly as a tool, not through eval, a script or a shell.",
  );
});

describe("run personas", () => {
  const IN = JSON.stringify({ type: "object", properties: { q: { type: "string" } } });
  const OUT = JSON.stringify({ type: "object", additionalProperties: false, required: ["answer"], properties: { answer: { type: "string" } } });
  const persona = (extra = "") => `runPersonas:
  - id: ask
    description: Answers.
    input: ask/in.json
    output: ask/out.json
${extra}`;

  test("a good run persona loads with its schemas and instructions", () => {
    const root = registryDir({ "pools.yaml": POOLS, "agents/x.yaml": agentYaml("x", persona()), "agents/x/ask/in.json": IN, "agents/x/ask/out.json": OUT });
    const { registry, problems } = loadRegistry(root);
    expect(problems).toEqual([]);
    const loaded = registry.runs.get(instructionsKey("x", "ask"))!;
    expect(loaded.output).toEqual(JSON.parse(OUT));
    expect(loaded.instructions.tools).toContain('in a run of the persona "ask"');
    expect(loaded.instructions.tools).toContain("`set_answer` (required)");
    expect(loaded.instructions.message).toContain("your last message is the output");
  });

  test("the checks", () => {
    const root = registryDir({
      "pools.yaml": POOLS,
      "agents/x.yaml": agentYaml(
        "x",
        `personas:
  - { id: ask, description: Chat. }
${persona("    tools: { mcp: [github], shell: false }\n    skills: [../../secret.md]")}`,
      ),
      "agents/x/ask/in.json": JSON.stringify({ type: "object", properties: { q: { oneOf: [] } } }),
      "agents/x/ask/out.json": JSON.stringify({ type: "object" }),
    });
    expect(messages(root)).toEqual([
      'error: agents/x.yaml runPersonas[0].id: the persona "ask" is there two times',
      "error: agents/x.yaml runPersonas[0].skills[0]: the path must be inside agents/x/",
      'error: agents/x.yaml runPersonas[0].tools.mcp[0]: "github" is not in grants: a run persona can only narrow the agent',
      'error: agents/x.yaml runPersonas[0].tools.mcp[0]: "github" has pull-request tools, and the persona has pullRequest "none": give it capabilities.pullRequest "draft" or "open", or no "github"',
      "warning: agents/x.yaml runPersonas[0].tools: Sand has no tool profile yet (S4): shell and web set to false are instructions only",
    ]);
  });

  test("capabilities: a persona only narrows the agent; pull-request upstreams need a pullRequest capability", () => {
    const files = (agentLevel: string, personaLevel: string, extra = "") => ({
      "pools.yaml": POOLS,
      "agents/x.yaml": agentYaml("x", `${agentLevel}${persona(`    capabilities: ${personaLevel}\n${extra}`)}grants: [{ upstream: github, maxTier: write }]\n`),
      "agents/x/ask/in.json": IN,
      "agents/x/ask/out.json": OUT,
    });
    expect(messages(registryDir(files("", "{ git: push-branch, pullRequest: open }")))).toEqual([
      'error: agents/x.yaml runPersonas[0].capabilities.git: "push-branch" is more than the agent\'s capabilities.git "read": a run persona can only narrow the agent',
      'error: agents/x.yaml runPersonas[0].capabilities.pullRequest: "open" is more than the agent\'s capabilities.pullRequest "none": a run persona can only narrow the agent',
    ]);
    const agentLevel = "capabilities: { git: push-branch, pullRequest: draft }\n";
    expect(messages(registryDir(files(agentLevel, "{ git: push-branch, pullRequest: draft }", "    tools: { mcp: [github] }\n")))).toEqual([]);
    expect(messages(registryDir(files(agentLevel, "{ git: read }", "    tools: { mcp: [github] }\n")))).toEqual([
      'error: agents/x.yaml runPersonas[0].tools.mcp[0]: "github" has pull-request tools, and the persona has pullRequest "none": give it capabilities.pullRequest "draft" or "open", or no "github"',
    ]);
    expect(messages(registryDir(files(agentLevel, "{ git: read, pullRequest: draft }")))).toEqual([
      'warning: agents/x.yaml runPersonas[0].capabilities: pullRequest "draft" with git "read": the agent cannot push the branch of a pull request',
    ]);
    const bad = loadRegistry(registryDir(files("", "{ git: write }"))).problems.map((problem) => problem.message).join("\n");
    expect(bad).toContain("push-branch");
  });

  test("an agent identity that is also an invoking service is refused, unless Sand denies it the audience", () => {
    const SHARED = entraAgentIdOf("x");
    const caller = agentYaml("caller").replace('invoke: { groups: ["00000000-0000-0000-0000-00000000b002"] }', `invoke: { services: ["${SHARED}"] }`);
    const files = { "pools.yaml": POOLS, "agents/caller.yaml": caller, "agents/x.yaml": agentYaml("x") };
    expect(messages(registryDir(files))).toEqual([
      "warning: agents/caller.yaml invoke.services: a service can only start runs, and the agent has no run personas",
      'error: agents/x.yaml environments.dev.entraAgentId: the agent identity is also a service in the invoke list of "caller": its sandboxes could start runs as that service. Use another identity, or set sandDeniesAgentPlaneAudience: true once Sand refuses this identity a token for Agent Plane\'s audience',
    ]);
    const denied = agentYaml("x").replace("pools: [shared] }", "pools: [shared], sandDeniesAgentPlaneAudience: true }");
    expect(messages(registryDir({ ...files, "agents/x.yaml": denied }))).toEqual(["warning: agents/caller.yaml invoke.services: a service can only start runs, and the agent has no run personas"]);
  });

  test("repositories (R-7): fixed entries are repository keys; input entries are string fields of the input", () => {
    const files = (repositories: string) => ({ "pools.yaml": POOLS, "agents/x.yaml": agentYaml("x", persona(`    repositories: ${repositories}\n`)), "agents/x/ask/in.json": IN, "agents/x/ask/out.json": OUT });
    expect(messages(registryDir(files("{ input: [q], fixed: [acme/tools, dev.azure.com/org/project/repo] }")))).toEqual([]);
    expect(messages(registryDir(files("{ fixed: [acme] }")))).toEqual([
      'error: agents/x.yaml runPersonas[0].repositories.fixed[0]: "acme" is not a repository key (owner/name, dev.azure.com/<org>/<project>/<repo> or <host>/<path>)',
    ]);
    expect(messages(registryDir(files("{ input: [nope] }")))).toEqual(['error: agents/x.yaml runPersonas[0].repositories.input[0]: "nope" is not a string property of the input schema']);
  });

  test("schemas outside the subset are refused", () => {
    const root = registryDir({
      "pools.yaml": POOLS,
      "agents/x.yaml": agentYaml("x", persona()),
      "agents/x/ask/in.json": JSON.stringify({ type: "object", properties: { q: { oneOf: [] } } }),
      "agents/x/ask/out.json": JSON.stringify({ type: "object" }),
    });
    expect(messages(root)).toEqual([
      'error: agents/x.yaml runPersonas[0].input: /properties/q: keyword "oneOf" is not supported',
      'error: agents/x.yaml runPersonas[0].input: /properties/q: needs "type", "enum" or "const"',
      'error: agents/x.yaml runPersonas[0].output: /: the output schema must have "additionalProperties": false (each property is an output tool)',
      "error: agents/x.yaml runPersonas[0].output: /: the output schema must have properties (each one is an output)",
    ]);
  });

  test("an output schema is in the portable subset (R-13): each name is part of a tool name", () => {
    const root = registryDir({
      "pools.yaml": POOLS,
      "agents/x.yaml": agentYaml("x", persona()),
      "agents/x/ask/in.json": IN,
      "agents/x/ask/out.json": JSON.stringify({
        type: "object",
        additionalProperties: false,
        required: ["ok"],
        properties: { ok: { type: "string" }, "bad-name": { type: "string" } },
      }),
    });
    expect(messages(root)).toEqual([
      'error: agents/x.yaml runPersonas[0].output: /properties/bad-name: an output name is a letter, then letters, digits or "_" (at most 60): it is part of the tool name',
    ]);
  });

  describe("the Orchestra link (orchestra.projects)", () => {
    const PERSONAS = "personas:\n  - { id: lead, description: d }\n  - { id: worker, description: d }\n";
    const link = (entries: string) => `orchestra:\n  projects:\n${entries}`;

    test("a good block loads: lead and worker are conversation personas; an agent with no personas names neither", () => {
      const { registry, problems } = loadRegistry(
        registryDir({
          "pools.yaml": POOLS,
          "agents/a.yaml": agentYaml("a", PERSONAS + link("    - { project: warehouse-management, lead: lead, worker: worker }\n    - { project: ops, lead: worker, worker: worker }\n")),
          "agents/b.yaml": agentYaml("b", link("    - project: warehouse-management\n")),
          "agents/c.yaml": agentYaml("c"),
        }),
      );
      expect(problems).toEqual([]);
      expect(registry.agents.get("a")!.orchestra!.projects).toEqual([
        { project: "warehouse-management", lead: "lead", worker: "worker" },
        { project: "ops", lead: "worker", worker: "worker" },
      ]);
      expect(registry.agents.get("b")!.orchestra!.projects).toEqual([{ project: "warehouse-management" }]);
      expect(registry.agents.get("c")!.orchestra).toBeUndefined();
    });

    test("an unknown persona is an error", () => {
      const root = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a", PERSONAS + link("    - { project: ops, lead: boss, worker: worker }\n")) });
      expect(messages(root)).toEqual(['error: agents/a.yaml orchestra.projects[0].lead: there is no conversation persona "boss" (lead, worker)']);
    });

    test("an agent with personas names both; an agent with no personas names neither", () => {
      const missing = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a", PERSONAS + link("    - { project: ops, lead: lead }\n")) });
      expect(messages(missing)).toEqual(["error: agents/a.yaml orchestra.projects[0].worker: name the worker persona: one of the agent's conversation personas (lead, worker)"]);
      const none = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a", link("    - { project: ops, lead: lead }\n")) });
      expect(messages(none)).toEqual(["error: agents/a.yaml orchestra.projects[0].lead: the agent has no conversation personas: leave lead out (the agent's own instructions apply)"]);
    });

    test("a project key is there once for each agent", () => {
      const root = registryDir({
        "pools.yaml": POOLS,
        "agents/a.yaml": agentYaml("a", PERSONAS + link("    - { project: ops, lead: lead, worker: worker }\n    - { project: ops, lead: worker, worker: worker }\n")),
      });
      expect(messages(root)).toEqual(['error: agents/a.yaml orchestra.projects[1].project: the project "ops" is there two times']);
      // Two agents may name one project.
      const two = registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a", link("    - project: ops\n")), "agents/b.yaml": agentYaml("b", link("    - project: ops\n")) });
      expect(messages(two)).toEqual([]);
    });

    test("the shape is strict: a project key, at most 50 projects, no unknown fields", () => {
      const bad = (entries: string) => messages(registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a", link(entries)) }));
      expect(bad("    - project: Ops\n")[0]).toStartWith("error: agents/a.yaml orchestra.projects[0].project: must be an Orchestra project key");
      expect(bad("    - project: o\n")[0]).toStartWith("error: agents/a.yaml orchestra.projects[0].project: must be an Orchestra project key");
      expect(bad(`    - project: ${"o".repeat(41)}\n`)[0]).toStartWith("error: agents/a.yaml orchestra.projects[0].project: must be an Orchestra project key");
      expect(bad("    - { project: ops, owner: x }\n")).toHaveLength(1);
      const many = Array.from({ length: 51 }, (_, n) => `    - project: p${n}\n`).join("");
      expect(bad(many)).toEqual(["error: agents/a.yaml orchestra.projects: at most 50 projects"]);
      expect(bad(Array.from({ length: 50 }, (_, n) => `    - project: p${n}\n`).join(""))).toEqual([]);
      expect(messages(registryDir({ "pools.yaml": POOLS, "agents/a.yaml": agentYaml("a", "orchestra: { teams: [] }\n") }))).toHaveLength(1);
    });
  });
});
