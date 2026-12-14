import { describe, expect, test } from "bun:test";
import { runMcpServers } from "../src/runs/instructions.ts";
import { narrowCapabilities, repositoryKey, sessionPolicy, widens } from "../src/runs/policy.ts";
import { RunPersona } from "../src/registry/schema.ts";

describe("session policy (R-15)", () => {
  test("each level only narrows", () => {
    expect(narrowCapabilities({ git: "push-branch", pullRequest: "open" }, { git: "read", pullRequest: "draft" })).toEqual({ git: "read", pullRequest: "draft" });
    expect(narrowCapabilities({ git: "none", pullRequest: "none" }, { git: "push-branch", pullRequest: "open" })).toEqual({ git: "none", pullRequest: "none" });
    expect(widens({ git: "read", pullRequest: "draft" }, { git: "push-branch", pullRequest: "draft" })).toEqual(["git"]);
  });

  test("the policy of each git capability", () => {
    expect(sessionPolicy("footing", { git: "none", pullRequest: "none" })).toEqual({ git: "none", pullRequest: "none" });
    expect(sessionPolicy("footing", { git: "read", pullRequest: "none" })).toEqual({ git: "read", pullRequest: "none" });
    expect(sessionPolicy("footing", { git: "push-branch", pullRequest: "open" })).toEqual({ git: "push-branch", branchPrefix: "agent/footing/", pullRequest: "open" });
  });

  test("a repository URL or key becomes Sand's repository key (S7); anything else is null", () => {
    const cases: [string, string | null][] = [
      ["https://github.com/acme/widgets", "acme/widgets"],
      ["https://user:token@github.com/acme/widgets.git", "acme/widgets"],
      ["git@github.com:acme/widgets.git", "acme/widgets"],
      ["acme/widgets", "acme/widgets"],
      ["github.com/acme/widgets", "acme/widgets"],
      ["https://dev.azure.com/org/project/_git/repo", "dev.azure.com/org/project/repo"],
      ["https://org.visualstudio.com/DefaultCollection/project/_git/repo", "dev.azure.com/org/project/repo"],
      ["https://dev.azure.com/org/_git/repo", "dev.azure.com/org/repo/repo"],
      ["dev.azure.com/org/project/repo", "dev.azure.com/org/project/repo"],
      ["https://gitlab.example.com/group/sub/name.git", "gitlab.example.com/group/sub/name"],
      ["https://github.com/acme", null],
      ["https://github.com/acme/widgets/tree/main", null],
      ["widgets", null],
      ["file:///tmp/repo", null],
      ["acme/*", null],
      ["", null],
    ];
    for (const [text, key] of cases) expect([text, repositoryKey(text)]).toEqual([text, key]);
    expect(sessionPolicy("footing", { git: "read", pullRequest: "none" }, ["acme/widgets"])).toEqual({ git: "read", pullRequest: "none", repositories: ["acme/widgets"] });
  });

  test("pullRequest none: no pull-request upstream among the MCP servers", () => {
    const persona = RunPersona.parse({ id: "p", description: "d", input: "i.json", output: "o.json", tools: { mcp: ["github", "confluence"] } });
    expect(runMcpServers(persona, "default", "none")).toEqual({ default: { gateway: "default", tools: ["confluence__*"], enforce: true } });
    expect(runMcpServers(persona, "default", "draft")).toEqual({ default: { gateway: "default", tools: ["github__*", "confluence__*"], enforce: true } });
    const only = RunPersona.parse({ id: "p", description: "d", input: "i.json", output: "o.json", tools: { mcp: ["github"] } });
    expect(runMcpServers(only, "default", "none")).toBeUndefined();
  });
});
