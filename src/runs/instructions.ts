/**
 * What the Sand session of a run gets: the instructions (header, tools, preamble, skills, the output rule) and the
 * prompt (the input as JSON). docs/runs.md, "The session".
 */
import type { AgentDefinition, Capabilities, RunPersona } from "../registry/schema.ts";
import { PULL_REQUEST_UPSTREAMS } from "./policy.ts";
import { gatewayToolsLine, toolPattern } from "../registry/instructions.ts";
import type { JsonSchema } from "./json-schema.ts";
import { outputFields, type OutputState } from "./tools.ts";

/**
 * How the agent gives its output (platform ADR 0013): `tools` (amendment 6: a setter for each output field, on Agent
 * Plane's MCP server) or `message` (amendment 3, the first cut: the last message is one JSON object). `message` is
 * for a deployment whose Sand has no relay for the output tools yet.
 */
export type OutputMode = "tools" | "message";

/** The instructions of a run session. */
export function buildRunInstructions(
  agent: AgentDefinition,
  persona: RunPersona,
  preamble: string | undefined,
  skills: readonly { path: string; text: string }[],
  output: JsonSchema,
  mode: OutputMode,
): string {
  const parts: string[] = [];
  const header = [
    `You are the agent "${agent.displayName}" (${agent.id}) of Agent Plane, in a run of the persona "${persona.id}". ${persona.description}`,
    agent.description,
    "A run is one task with a typed input and a typed output. No person reads your messages while you work: do the task, then give the output.",
  ];
  if (persona.tools.mcp.length > 0) header.push(gatewayToolsLine(persona.tools.mcp));
  if (!persona.tools.shell) header.push("Do not use a shell or run commands in this run.");
  if (!persona.tools.web) header.push("Do not search or fetch the web in this run.");
  parts.push(header.join("\n"));
  if (preamble?.trim()) parts.push(preamble.trim());
  for (const skill of skills) parts.push(`## Skill: ${skill.path}\n\n${skill.text.trim()}`);
  parts.push(mode === "tools" ? toolsRule(output) : outputRule(output));
  return `${parts.join("\n\n")}\n`;
}

/** The output part with output tools (amendment 6). */
export function toolsRule(output: JsonSchema): string {
  const fields = outputFields(output).map((field) => {
    const about = typeof field.schema.description === "string" ? `: ${field.schema.description}` : "";
    return `- \`set_${field.name}\` (${field.required ? "required" : "optional"})${about}`;
  });
  return [
    "## Output",
    "",
    "Give the output of this run with the output tools (MCP tools, called directly): one setter for each output, and",
    "`get_outputs` to read what is set. Each setter checks the value and answers with the problems or with what is",
    "still missing. Setting an output again replaces it. Think and work in free text as you like; only the setters",
    "count as the output. Set every required output before you end your turn.",
    "",
    ...fields,
    "",
    "The JSON Schema of the whole output:",
    "",
    JSON.stringify(output, null, 2),
  ].join("\n");
}

export function outputRule(output: JsonSchema): string {
  return [
    "## Output",
    "",
    "When the work is done, your last message is the output: one JSON object that matches this JSON Schema, with no",
    "other text and no code fence.",
    "",
    JSON.stringify(output, null, 2),
  ].join("\n");
}

/** The prompt of a run: the input as JSON. */
export function runPrompt(input: unknown): string {
  return ["The input of this run (JSON, checked against the input schema):", "", JSON.stringify(input, null, 2), "", "Do the task now."].join("\n");
}

/** The hint when a turn ends with an output missing or not valid (amendment 6; the cap is the persona's). */
export function hintPrompt(state: OutputState, mode: OutputMode): string {
  const lines = ["The output of this run is not complete yet."];
  if (state.missing.length > 0) lines.push(`Still missing: ${state.missing.join(", ")}.`);
  for (const [name, problems] of Object.entries(state.invalid)) {
    lines.push(`${name === "/" ? "The whole output" : `"${name}"`}: ${problems.slice(0, 5).join("; ")}`);
  }
  lines.push("");
  lines.push(
    mode === "tools"
      ? "Set the missing or wrong outputs with their set_<field> tools (get_outputs shows what is set), then end your turn."
      : "Answer again with only the JSON object that matches the output schema: no other text and no code fence.",
  );
  return lines.join("\n");
}

/**
 * The prompt of a resume (amendment 8): the input again, the outputs that are set (they stay), and what is missing.
 * In a new session the agent starts from nothing but this; a pushed branch is in the outputs, if the persona has one.
 */
export function resumePrompt(input: unknown, state: OutputState, reason: string, mode: OutputMode): string {
  const lines = [
    `This run stopped (${reason || "the turn ended early"}) and resumes now. Continue the task; do not start over where`,
    "work is kept (the outputs below, and any branch that you pushed).",
    "",
    "The input of this run (JSON, checked against the input schema):",
    "",
    JSON.stringify(input, null, 2),
    "",
    `The outputs that are set (kept): ${JSON.stringify(state.outputs)}`,
  ];
  if (state.missing.length > 0) lines.push(`Still missing: ${state.missing.join(", ")}.`);
  lines.push("");
  lines.push(mode === "tools" ? "Set the missing outputs with their set_<field> tools, then end your turn." : "When the work is done, answer with only the JSON object of the whole output.");
  return lines.join("\n");
}

/**
 * The MCP servers of a run session: the gateway tools of the persona's upstreams only. With `pullRequest: none`, no
 * upstream that has pull-request tools (`PULL_REQUEST_UPSTREAMS`; `agentplane check` refuses such a persona too).
 */
export function runMcpServers(persona: RunPersona, gateway: string, pullRequest: Capabilities["pullRequest"] = persona.capabilities.pullRequest): Record<string, { gateway: string; tools: string[] }> | undefined {
  const upstreams = persona.tools.mcp.filter((upstream) => pullRequest !== "none" || !PULL_REQUEST_UPSTREAMS.includes(upstream));
  if (upstreams.length === 0) return undefined;
  return { [gateway]: { gateway, tools: upstreams.map(toolPattern) } };
}
