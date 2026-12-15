/**
 * The output tools of a run (platform ADR 0013 amendment 6; docs/runs.md, "Output tools"): one setter for each
 * top-level field of the persona's output schema (`set_<field>`), and `get_outputs`. A setter checks the value against
 * its part of the schema and answers with the exact problems or the fields still missing. Setting a field again
 * replaces it. There is no submit tool: the end of a turn is the check point (src/runs/engine.ts).
 *
 * Agent Plane serves the tools as a small MCP server (streamable HTTP, JSON answers only) at `/v1/run-tools/mcp`.
 * Sand reaches it through the relay of Agent Plane's agent-host entry (R-12, `mcp: true`; sand docs/agent-host.md
 * section 14): Sand's managed identity signs in, `x-sand-session` names the session, which gives the run, and
 * `x-sand-principal` names the owner of the sandbox, which must be the run's owner: `agent:<identity>`, or
 * `user:<object ID>` for a run that a person owns (R-7). A call without `x-sand-principal` is refused.
 */
import { validateJson, type JsonSchema } from "./json-schema.ts";
import { isTerminal, type RunRecord, type RunStore } from "./store.ts";

/** An output field name: a part of a tool name (`set_<field>`, at most 64 characters). */
export const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
export const GET_OUTPUTS = "get_outputs";
export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

export interface OutputField {
  name: string;
  schema: JsonSchema;
  required: boolean;
}

export function outputFields(output: JsonSchema): OutputField[] {
  const properties = (output.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set((output.required ?? []) as string[]);
  return Object.entries(properties).map(([name, schema]) => ({ name, schema, required: required.has(name) }));
}

/** Problems of an output schema outside the portable subset (R-13), beyond `checkSchema`. Empty = fine. */
export function checkOutputSubset(output: JsonSchema): string[] {
  const problems: string[] = [];
  if (output.type !== "object") problems.push(`/: the output schema must have "type": "object"`);
  if (output.additionalProperties !== false) problems.push(`/: the output schema must have "additionalProperties": false (each property is an output tool)`);
  const fields = outputFields(output);
  if (fields.length === 0) problems.push("/: the output schema must have properties (each one is an output)");
  for (const field of fields) {
    if (!FIELD_NAME.test(field.name)) problems.push(`/properties/${field.name}: an output name is a letter, then letters, digits or "_" (at most 60): it is part of the tool name`);
  }
  for (const name of (output.required ?? []) as string[]) {
    if (!fields.some((field) => field.name === name)) problems.push(`/required: "${name}" is not a property`);
  }
  return problems;
}

/** The problems of each field, by name. */
export type Invalid = Record<string, string[]>;

export interface OutputState {
  /** The fields that are set (each one valid on its own). */
  outputs: Record<string, unknown>;
  /** Required fields that are not set. */
  missing: string[];
  /** The last problems of a field (a set that failed), and `/` for rules of the whole object. */
  invalid: Invalid;
  /** Every required field is set and the whole object is valid. */
  complete: boolean;
}

/** The state of a run's outputs: the setters keep each field valid; the whole object is checked here. */
export function outputState(output: JsonSchema, outputs: Record<string, unknown> | null, invalid: Invalid | null): OutputState {
  const set = outputs ?? {};
  const missing = outputFields(output)
    .filter((field) => field.required && !(field.name in set))
    .map((field) => field.name);
  const all: Invalid = { ...(invalid ?? {}) };
  if (missing.length === 0) {
    // Rules that cross fields: a field check alone cannot see them.
    const whole = validateJson(output, set);
    if (whole.length > 0) all["/"] = whole;
    else delete all["/"];
  } else {
    delete all["/"];
  }
  return { outputs: set, missing, invalid: all, complete: missing.length === 0 && !all["/"] && Object.keys(all).length === 0 };
}

/**
 * Set one field: check it against its part of the schema. Returns the answer text for the agent. The read of the
 * run's outputs and their write are one transaction: two set calls at once (two fields) both stay, and a run that
 * ended meanwhile is not changed.
 */
export async function setOutput(store: RunStore, run: RunRecord, output: JsonSchema, name: string, value: unknown, now: string): Promise<{ ok: boolean; text: string; run: RunRecord }> {
  const field = outputFields(output).find((entry) => entry.name === name);
  if (!field) return { ok: false, text: `set failed: "${name}" is not an output of this run`, run };
  const problems = validateJson(field.schema, value, `/${name}`);
  const result = await store.db.tx(async (tx) => {
    const current = (await store.get(run.id, tx)) ?? run;
    if (isTerminal(current.status)) return { ended: current };
    const outputs = { ...(current.outputs ?? {}) };
    const invalid = { ...(current.invalid ?? {}) };
    if (problems.length > 0) {
      invalid[name] = problems.slice(0, 20);
    } else {
      outputs[name] = value;
      delete invalid[name];
    }
    // A tool call is activity of the session (the heartbeat of src/runs/engine.ts).
    return { next: await store.update(run.id, { outputs, invalid, updatedAt: now, activityAt: now }, tx), outputs, invalid };
  });
  if ("ended" in result) return { ok: false, text: `set failed: the run has ended (${result.ended!.status}); outputs cannot change now`, run: result.ended! };
  const { next, outputs, invalid } = result;
  const state = outputState(output, outputs, invalid);
  if (problems.length > 0) return { ok: false, text: `set failed: ${problems.slice(0, 20).join("; ")}. Fix the value and call set_${name} again.`, run: next };
  return { ok: true, text: `set ${name}. ${stateLine(state)}`, run: next };
}

/** One line: what is still missing or wrong, or that the outputs are complete. */
export function stateLine(state: OutputState): string {
  const parts: string[] = [];
  if (state.missing.length > 0) parts.push(`still missing: ${state.missing.join(", ")}`);
  const wrong = Object.entries(state.invalid).filter(([name]) => name !== "/");
  if (wrong.length > 0) parts.push(`not valid: ${wrong.map(([name]) => name).join(", ")}`);
  if (state.invalid["/"]) parts.push(`the whole output: ${state.invalid["/"].slice(0, 5).join("; ")}`);
  return parts.length > 0 ? `${parts.join(". ")}.` : "Every output is set and valid: end your turn when the work is done.";
}

/** The MCP tools of a run: the setters and `get_outputs`. */
export function outputTools(output: JsonSchema) {
  const tools: { name: string; description: string; inputSchema: JsonSchema }[] = outputFields(output).map((field) => ({
    name: `set_${field.name}`,
    description: [
      `Set the output "${field.name}" of this run${field.required ? " (required)" : " (optional)"}. Setting it again replaces it.`,
      typeof field.schema.description === "string" ? field.schema.description : "",
    ]
      .filter(Boolean)
      .join(" "),
    inputSchema: { type: "object", properties: { value: field.schema }, required: ["value"], additionalProperties: false },
  }));
  tools.push({
    name: GET_OUTPUTS,
    description: "Read the outputs of this run that are set, the required outputs still missing, and the last problems of each.",
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  });
  return tools;
}

export interface RunToolsOptions {
  store: RunStore;
  /** The output schema of a run, from the registry of now. */
  output: (run: RunRecord) => JsonSchema | null;
  now: () => Date;
  onChange?: (run: RunRecord) => void;
}

type JsonRpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

function rpc(id: JsonRpc["id"], result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, result });
}

function rpcError(id: JsonRpc["id"], code: number, message: string, status = 200): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, { status });
}

/**
 * The MCP endpoint of the output tools. `sessionId` is Sand's session (the gateway's `x-sand-session` header) and
 * `principal` the owner of the sandbox (`x-sand-principal`); the caller is already checked (Sand's app ID).
 */
export async function handleRunTools(request: Request, sessionId: string | null, options: RunToolsOptions, principal: string | null): Promise<Response> {
  if (request.method === "GET" || request.method === "DELETE") return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  let message: JsonRpc;
  try {
    message = (await request.json()) as JsonRpc;
  } catch {
    return rpcError(null, -32700, "the body is not JSON", 400);
  }
  if (!message || typeof message !== "object" || Array.isArray(message) || typeof message.method !== "string") {
    return rpcError(null, -32600, "send one JSON-RPC request", 400);
  }
  const { id, method, params = {} } = message;
  // A notification (no id) has no answer.
  if (id === undefined || method.startsWith("notifications/")) return new Response(null, { status: 202 });
  if (method === "initialize") {
    const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
    return rpc(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "agentplane-run-tools", version: "1" },
      instructions: "The output tools of this Agent Plane run: set each output with its set_<field> tool; get_outputs reads them.",
    });
  }
  if (method === "ping") return rpc(id, {});

  const run = sessionId ? await options.store.bySession(sessionId) : null;
  if (!run) return rpcError(id, -32001, sessionId ? "this Sand session is not an Agent Plane run" : "the x-sand-session header is missing");
  // The relay names the owner of the sandbox: it must be the run's (a second check besides the session).
  if (!principal) return rpcError(id, -32001, "the x-sand-principal header is missing");
  if (principal.toLowerCase() !== (run.owner ?? `agent:${run.identity}`).toLowerCase()) {
    return rpcError(id, -32001, "the sandbox's owner is not the owner of this run");
  }
  const output = options.output(run);
  if (!output) return rpcError(id, -32001, `the persona "${run.persona}" of the run is gone from the registry`);

  if (method === "tools/list") return rpc(id, { tools: outputTools(output) });
  if (method !== "tools/call") return rpcError(id, -32601, `no method "${method}"`);

  const name = typeof params.name === "string" ? params.name : "";
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  const answer = (text: string, isError = false, structured?: unknown) =>
    rpc(id, { content: [{ type: "text", text }], ...(structured === undefined ? {} : { structuredContent: structured }), ...(isError ? { isError: true } : {}) });
  if (name === GET_OUTPUTS) {
    const state = outputState(output, run.outputs, run.invalid);
    const view = { outputs: state.outputs, missing: state.missing, invalid: state.invalid };
    return answer(`${JSON.stringify(view)}\n${stateLine(state)}`, false, view);
  }
  if (!name.startsWith("set_")) return rpcError(id, -32602, `no tool "${name}"`);
  if (isTerminal(run.status)) return answer(`set failed: the run has ended (${run.status}); outputs cannot change now`, true);
  if (!("value" in args)) return answer(`set failed: give the output as "value"`, true);
  const result = await setOutput(options.store, run, output, name.slice(4), args.value, options.now().toISOString());
  options.onChange?.(result.run);
  return answer(result.text, !result.ok);
}
