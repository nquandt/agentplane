import { describe, expect, test } from "bun:test";
import { runMcpServers } from "../src/runs/instructions.ts";
import { narrowCapabilities, sessionPolicy, widens } from "../src/runs/policy.ts";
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

  test("pullRequest none: no pull-request upstream among the MCP servers", () => {
    const persona = RunPersona.parse({ id: "p", description: "d", input: "i.json", output: "o.json", tools: { mcp: ["github", "confluence"] } });
    expect(runMcpServers(persona, "default", "none")).toEqual({ default: { gateway: "default", tools: ["confluence__*"] } });
    expect(runMcpServers(persona, "default", "draft")).toEqual({ default: { gateway: "default", tools: ["github__*", "confluence__*"] } });
    const only = RunPersona.parse({ id: "p", description: "d", input: "i.json", output: "o.json", tools: { mcp: ["github"] } });
    expect(runMcpServers(only, "default", "none")).toBeUndefined();
  });
});
