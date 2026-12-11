/**
 * The agent of a run on the fake Sand (AGENTPLANE_FAKE_SAND=1): it gives the outputs as a real agent does, through
 * the output tools (`POST /v1/run-tools/mcp` as Sand's host relay, with `x-sand-session` and `x-sand-principal`), so the
 * same path is checked as on Sand. Without the output tools it answers the outputs as its last message.
 *
 * The outputs are an example value of the persona's output schema, except for the agent of Footing's conformance
 * suite (`conformance`, persona `sum`; vendor/footing): it adds the input's numbers, and keeps a run with
 * `metadata.scenario` `cancel` going until it is cancelled (footing docs/specs/agent-run-api.md, "In Agent Plane's CI").
 */
import type { Registry } from "../registry/load.ts";
import { instructionsKey } from "../registry/instructions.ts";
import type { FakePromptView } from "../sand.ts";
import { exampleValue } from "./json-schema.ts";
import type { RunStore } from "./store.ts";

export const CONFORMANCE_AGENT = "conformance";
export const CONFORMANCE_PERSONA = "sum";

export interface FakeRunAgentOptions {
  registry: () => Registry;
  store: () => RunStore | undefined;
  /** The output tools: Sand's caller. Not set: the agent answers the outputs as its last message. */
  tools: () => { caller: string } | undefined;
  /** Agent Plane's API, for the output tools. */
  api: () => ((request: Request) => Promise<Response>) | undefined;
}

const isConformance = (labels: Record<string, string>) =>
  labels["agentplane.agent"] === CONFORMANCE_AGENT && labels["agentplane.persona"] === CONFORMANCE_PERSONA;

/** The conformance agent's answer: the sum of `numbers`, and a sentence. */
export function conformanceOutputs(input: unknown): { sum: number; explanation: string } {
  const numbers = (input as { numbers?: unknown } | null)?.numbers;
  const list = Array.isArray(numbers) ? numbers.filter((n): n is number => typeof n === "number") : [];
  const sum = list.reduce((a, b) => a + b, 0);
  return { sum, explanation: `I added the ${list.length} numbers of the input: ${sum}.` };
}

export function fakeRunAgent(options: FakeRunAgentOptions) {
  /** One MCP tool call, as Sand's gateway makes it: `principal` is the sandbox's owner. Returns the problem, or null. */
  async function callTool(sessionId: string, principal: string, caller: string, name: string, value: unknown): Promise<string | null> {
    const api = options.api();
    if (!api) return "no API";
    const response = await api(
      new Request("http://agentplane/v1/run-tools/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-agentplane-principal": caller,
          "x-agentplane-roles": "AgentPlane.Invoke",
          "x-sand-session": sessionId,
          "x-sand-principal": principal,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { value } } }),
      }),
    );
    const body = (await response.json().catch(() => null)) as { error?: { message?: string }; result?: { isError?: boolean; content?: { text?: string }[] } } | null;
    if (!response.ok || !body || body.error) return body?.error?.message ?? `the output tools answered ${response.status}`;
    if (body.result?.isError) return body.result.content?.[0]?.text ?? "the tool failed";
    return null;
  }

  return {
    /** A conformance run with `metadata.scenario: cancel` runs until it is cancelled. */
    hold(prompt: FakePromptView): boolean {
      return prompt.labels["agentplane.kind"] === "run" && isConformance(prompt.labels) && prompt.labels["agentplane.meta.scenario"] === "cancel";
    },

    /** The answer of a run's turn; null for a prompt that is not a run's. */
    async answer(prompt: FakePromptView): Promise<string | null | undefined> {
      if (prompt.labels["agentplane.kind"] !== "run") return undefined;
      const loaded = options.registry().runs.get(instructionsKey(prompt.labels["agentplane.agent"] ?? "", prompt.labels["agentplane.persona"]));
      if (!loaded) return null;
      const run = options.store()?.get(prompt.labels["agentplane.run"] ?? "");
      const outputs = isConformance(prompt.labels) ? conformanceOutputs(run?.input) : (exampleValue(loaded.output) as Record<string, unknown>);
      const tools = options.tools();
      if (!tools || !run) return JSON.stringify(outputs);
      for (const [field, value] of Object.entries(outputs)) {
        const problem = await callTool(prompt.sessionId, run.owner ?? `agent:${run.identity}`, tools.caller, `set_${field}`, value);
        if (problem) return `I could not set ${field}: ${problem}`;
      }
      return "Done: the outputs are set (a fake answer).";
    },
  };
}
