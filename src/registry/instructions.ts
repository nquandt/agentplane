/**
 * What a Sand session of an agent gets: the system instructions and the gateway tools (`POST /v1/sessions`,
 * fields `instructions` and `mcp`, Sand docs/mcp.md).
 */
import type { AgentDefinition, Persona } from "./schema.ts";

/** Sand's limit on `instructions`, in UTF-8 bytes. */
export const MAX_INSTRUCTIONS_BYTES = 32 * 1024;

/** The persona of a conversation: the chosen one, else the agent's first persona (the "Default" of the web app). */
export function effectivePersona(agent: AgentDefinition, chosen?: string): Persona | undefined {
  if (chosen) return agent.personas.find((persona) => persona.id === chosen);
  return agent.personas[0];
}

/** The instructions of a session: a header with the agent's name and description, then the persona's file text. */
export function buildInstructions(agent: AgentDefinition, persona: Persona | undefined, personaText: string | undefined): string {
  const header = [`You are the agent "${agent.displayName}" (${agent.id}) of Agent Plane.`, agent.description];
  if (persona) header.push(`Persona: ${persona.id}. ${persona.description}`);
  const upstreams = [...new Set(agent.grants.map((grant) => grant.upstream))];
  if (upstreams.length > 0) header.push(gatewayToolsLine(upstreams));
  const text = personaText?.trim();
  return text ? `${header.join("\n")}\n\n${text}\n` : `${header.join("\n")}\n`;
}

/**
 * The line about the gateway tools. Without it a model can try to reach them through a code runner of the harness
 * (seen on 2026-12-04 with omp: `eval` with `__omp_call_tool__`, "Unknown tool"), and then say the tools are missing.
 */
export function gatewayToolsLine(upstreams: string[]): string {
  const names = upstreams.map((upstream) => `\`${toolPattern(upstream)}\``).join(", ");
  return `Your gateway tools (${names}) are MCP tools: call each one directly as a tool, not through eval, a script or a shell.`;
}

/**
 * The part of a thread's instructions (0.6.0, src/mention.ts): several people talk in a thread, and the agent sees
 * only the messages that mention it, each with the earlier messages since its last reply.
 */
export const THREAD_NOTE = [
  "This session is a thread of a team room: several people talk in it, and they talk to each other too.",
  "You see a message only when a person mentions you (@ and your name or ID). Then the prompt gives the messages of the",
  "thread since your last reply (who wrote each one, when, and the text), and then the message that mentions you.",
  "Use those messages as the context of the question, answer the person who mentioned you, and do not answer the earlier",
  "messages one by one. Your earlier replies and the messages before them are in this session already.",
].join(" ");

/** The instructions of a thread's session: the agent's instructions, then `THREAD_NOTE`. */
export function threadInstructions(instructions: string | undefined): string {
  return instructions ? `${instructions.trimEnd()}

${THREAD_NOTE}
` : `${THREAD_NOTE}
`;
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The key of `Registry.instructions`. Persona "": the agent has no persona. */
export const instructionsKey = (agentId: string, personaId = "") => `${agentId}/${personaId}`;

/**
 * Sand's MCP servers of a session: the gateway's tools of each granted upstream (`<upstream>__*`). No grants: none.
 * The server has the name of the gateway, so that its tools join the platform entry of that gateway (Sand
 * docs/mcp.md, "Tools of a gateway"); with the gateway "default" it is `default`.
 */
export function mcpServers(agent: AgentDefinition, gateway: string): Record<string, { gateway: string; tools: string[] }> | undefined {
  const upstreams = [...new Set(agent.grants.map((grant) => grant.upstream))];
  if (upstreams.length === 0) return undefined;
  return { [gateway]: { gateway, tools: upstreams.map(toolPattern) } };
}

/** The gateway tools of one granted upstream: `<upstream>__*` (the gateway names a tool `<upstream>__<tool>`). */
export const toolPattern = (upstream: string) => `${upstream}__*`;
