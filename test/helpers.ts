import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Caller } from "../src/auth.ts";

export const EXAMPLE = join(import.meta.dir, "..", "examples", "registry");

export const LAB_SPONSOR = "00000000-0000-0000-0000-00000000a001";
export const LAB_MAINTAINERS = "00000000-0000-0000-0000-00000000b001";
export const LAB_TEAM = "00000000-0000-0000-0000-00000000b002";
export const ENGINEERS = "00000000-0000-0000-0000-00000000b004";
export const PERSON = "11111111-1111-1111-1111-111111111111";

export function person(groups: string[] = [], extra: Partial<Caller> = {}): Caller {
  return { principal: `user:${PERSON}`, name: null, userId: PERSON, groups, groupsOverage: false, roles: [], chain: [], via: "dev", ...extra };
}

export function agent(id: string, chain: string[] = [`user:${PERSON}`]): Caller {
  return { principal: `agent:${id}`, name: null, userId: null, groups: [], groupsOverage: false, roles: [], chain, via: "dev" };
}

/** Write a registry from a map of relative path to file text, and return its folder. */
export function registryDir(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "agentplane-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

export const POOLS = `pools:
  - { id: shared, owner: { kind: platform, id: platform }, hostsAgents: true }
`;

/**
 * The Entra agent ID of a test agent: one for each agent ID (`agentplane check` refuses one identity for two agents).
 * The ID of the agent "x" is 00000000-0000-0000-0000-000000000078 (the hex of its characters).
 */
export function entraAgentIdOf(id: string): string {
  return `00000000-0000-0000-0000-${Buffer.from(id).toString("hex").slice(-12).padStart(12, "0")}`;
}

export function agentYaml(id: string, extra = ""): string {
  return `id: ${id}
displayName: ${id}
description: The ${id} agent.
team: ${id}
sponsors: ["00000000-0000-0000-0000-00000000a001"]
invoke: { groups: ["00000000-0000-0000-0000-00000000b002"] }
environments:
  dev: { entraAgentId: "${entraAgentIdOf(id)}", pools: [shared] }
${extra}`;
}

/** The part of the fake Sand that `finishTurns` uses. */
interface Turns {
  readonly sessions: ReadonlyMap<string, { prompts: readonly { status: string; final?: string | null }[] }>;
  finish(sessionId: string): Promise<void>;
}

/**
 * End every turn that runs in a fake Sand in manual mode, also the queued turns that each end starts. A test waits on
 * this, not on a timer.
 */
export async function finishTurns(sand: Turns): Promise<void> {
  for (const [id, session] of sand.sessions) {
    while (session.prompts.some((prompt) => prompt.status === "processing" && !prompt.final)) await sand.finish(id);
  }
}
