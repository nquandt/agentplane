import type { AgentRunClient, Clock, Sleep } from "./client.ts";
import { waitForRun } from "./client.ts";
import { type ErrorCode, isAgentRunError } from "./errors.ts";
import { checkInputSchema, checkOutputSchema, type JsonSchema, validateJson } from "./json-schema.ts";
import type { AgentRun, AgentRunRequest, Feature } from "./schemas.ts";
import { FEATURES, isTerminal, RUN_STATUSES } from "./schemas.ts";

// The conformance suite of the Agent Run API (docs/specs/agent-run-api.md#conformance-suite), for the typed-runs
// contract of Agent Plane. It drives any `AgentRunClient`: the fake in Footing's tests, or `agent-run-http` pointed at
// a host by `bun run conformance`. Required scenarios fail the suite; optional ones are reported, never failed.
//
// The suite runs one run persona whose schemas it knows: `CONFORMANCE_PERSONA` (input `{ numbers }`, output
// `{ sum, explanation }`). A host registers it as written in `conformance/registry` of this package, and the suite
// checks that the host serves exactly these schemas. A host on a fake agent (Agent Plane's fake Sand sets an example
// value of the output schema) passes every required scenario; the right sum is the optional scenario 3, for a host
// with a real agent.

export const CONFORMANCE_NUMBERS = [3, 4, 5, 7] as const;
export const CONFORMANCE_SUM = CONFORMANCE_NUMBERS.reduce((a, b) => a + b, 0);

/** The agent and run persona the suite runs by default. */
export const CONFORMANCE_AGENT = "conformance";
export const CONFORMANCE_PERSONA = "sum";

/** The persona's input schema (`conformance/registry/agents/conformance/sum/input.schema.json`). */
export const CONFORMANCE_INPUT_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["numbers"],
  properties: {
    numbers: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      description: "The numbers to add.",
      items: { type: "integer", minimum: -1000000, maximum: 1000000 },
    },
  },
};

/** The persona's output schema (`conformance/registry/agents/conformance/sum/output.schema.json`), in the R-13 subset. */
export const CONFORMANCE_OUTPUT_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["sum", "explanation"],
  properties: {
    sum: { type: "integer", description: "The sum of the input's numbers." },
    explanation: { type: "string", maxLength: 500, description: "One short sentence." },
  },
};

/** The `metadata.scenario` of each run the suite starts; a scripted fake answers by it. */
export const SCENARIOS = {
  run: "typed-run",
  idempotency: "idempotency",
  cancel: "cancel",
  probe: "probe",
} as const;

export interface ConformanceOptions {
  /** The agent to run (default `conformance`). */
  agent?: string;
  /** Its run persona with the suite's schemas (default `sum`). */
  persona?: string;
  /** Sent as `requestedBy` on each run, and checked in the echo (`user:<object id>`). */
  requestedBy?: string;
  clock: Clock;
  sleep: Sleep;
  /** Local deadline per run (default 15 minutes). */
  runTimeoutMs?: number;
  /** Prefix of the idempotency keys; default `conformance-<epoch ms>`, unique per suite run. */
  keyPrefix?: string;
  /** Long poll seconds on each poll (0 = Retry-After only); also turns on the long-poll scenario. */
  waitSeconds?: number;
  log?: (line: string) => void;
}

export type ScenarioStatus = "pass" | "fail" | "skip";
/** A feature the host lists in `features` of `GET /v1/agents` (`advertised`), or not. */
export type FeatureStatus = "advertised" | "not-advertised" | "unknown";

export interface ScenarioResult {
  id: string;
  title: string;
  required: boolean;
  status: ScenarioStatus;
  problems: string[];
}

export interface ConformanceReport {
  ok: boolean;
  scenarios: ScenarioResult[];
  features: Record<Feature, FeatureStatus>;
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v as object)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}
const same = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

export async function runConformance(client: AgentRunClient, opts: ConformanceOptions): Promise<ConformanceReport> {
  const log = opts.log ?? (() => {});
  const agent = opts.agent ?? CONFORMANCE_AGENT;
  const persona = opts.persona ?? CONFORMANCE_PERSONA;
  const prefix = opts.keyPrefix ?? `conformance-${opts.clock.now().getTime()}`;
  let n = 0;
  const key = (label: string) => `${prefix}-${++n}-${label}`;
  const features = Object.fromEntries(FEATURES.map((f) => [f, "unknown" as FeatureStatus])) as Record<
    Feature,
    FeatureStatus
  >;
  const scenarios: ScenarioResult[] = [];

  const base = (scenario: string, extra: Partial<AgentRunRequest> = {}): AgentRunRequest => ({
    agent,
    persona,
    ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}),
    identity: { mode: "service" },
    input: { numbers: [...CONFORMANCE_NUMBERS] },
    correlationId: `${prefix}-${scenario}`,
    limits: { timeoutSeconds: 600 },
    metadata: { client: "agent-run-conformance", scenario },
    ...extra,
  });

  const wait = (runId: string) =>
    waitForRun(client, runId, {
      clock: opts.clock,
      sleep: opts.sleep,
      timeoutMs: opts.runTimeoutMs ?? 15 * 60_000,
      ...(opts.waitSeconds !== undefined ? { waitSeconds: opts.waitSeconds } : {}),
    });

  async function scenario(
    id: string,
    title: string,
    required: boolean,
    body: (problems: string[]) => Promise<ScenarioStatus | undefined>,
  ): Promise<void> {
    const problems: string[] = [];
    let status: ScenarioStatus;
    try {
      status = (await body(problems)) ?? (problems.length ? "fail" : "pass");
    } catch (err) {
      problems.push(`threw: ${(err as Error).message}`);
      status = "fail";
    }
    if (status === "pass" && problems.length) status = "fail";
    log(`${status.toUpperCase().padEnd(4)} ${id} ${title}${problems.length ? `\n  - ${problems.join("\n  - ")}` : ""}`);
    scenarios.push({ id, title, required, status, problems });
  }

  /** The fields every run echoes and carries in every state. */
  function checkRun(run: AgentRun, req: AgentRunRequest, problems: string[], when: string): void {
    const at = (p: string) => problems.push(`${when}: ${p}`);
    if (run.agent !== req.agent) at(`agent is ${run.agent}, sent ${req.agent}`);
    if (run.persona !== persona) at(`persona is ${run.persona}, sent ${persona}`);
    if (run.identity.mode !== "service") at(`identity.mode is ${run.identity.mode}`);
    if (!same(run.input, req.input)) at("input not echoed");
    if (req.correlationId && run.correlationId !== req.correlationId) at("correlationId not echoed");
    if (req.requestedBy && run.requestedBy?.toLowerCase() !== req.requestedBy.toLowerCase())
      at(`requestedBy not echoed (got ${JSON.stringify(run.requestedBy)})`);
    for (const [k, v] of Object.entries(req.metadata ?? {})) {
      if (run.metadata[k] !== v) at(`metadata.${k} not echoed (got ${JSON.stringify(run.metadata[k])})`);
    }
    if (Date.parse(run.deadlineAt) < Date.parse(run.createdAt)) at("deadlineAt is before createdAt");
    if (Number.isNaN(Date.parse(run.updatedAt))) at("updatedAt is not a time");
    if (isTerminal(run.status) && run.expiresAt === null) at("expiresAt is null on a run that ended");
    if (!isTerminal(run.status) && run.expiresAt !== null) at("expiresAt is set on an active run");
    if (isTerminal(run.status) && !run.finishedAt) at("finishedAt missing on a run that ended");
    if (run.resumes < 0) at("resumes below 0");
    for (const [field, value] of Object.entries(run.outputs)) {
      const sub = (CONFORMANCE_OUTPUT_SCHEMA.properties as Record<string, JsonSchema>)[field];
      if (!sub) at(`outputs.${field} is not a field of the output schema`);
      else for (const p of validateJson(sub, value, `/${field}`)) at(`outputs ${p}`);
    }
  }

  async function expectError(code: ErrorCode, call: () => Promise<unknown>, what: string, problems: string[]) {
    try {
      await call();
      problems.push(`${what}: accepted, expected ${code}`);
      return null;
    } catch (err) {
      if (!isAgentRunError(err)) problems.push(`${what}: ${(err as Error).message}, expected ${code}`);
      else if (err.code !== code) problems.push(`${what}: ${err.code}, expected ${code}`);
      return isAgentRunError(err) ? err : null;
    }
  }

  // 1. The agent, its run persona and the persona's schemas.
  await scenario("1", "GET /v1/agents lists the run persona; its schemas are the suite's", true, async (problems) => {
    const agents = await client.agents();
    const found = agents.find((a) => a.id === agent);
    if (!found) {
      problems.push(`agent "${agent}" not listed (got ${agents.map((a) => a.id).join(", ") || "none"})`);
      return "fail";
    }
    const listed = found.personas.find((p) => p.id === persona);
    if (!listed) problems.push(`persona "${persona}" not listed for "${agent}"`);
    else if (listed.kind !== "run") problems.push(`persona "${persona}" has kind ${listed.kind}, expected run`);
    const advertised = new Set(found.features ?? []);
    for (const f of FEATURES) features[f] = advertised.has(f) ? "advertised" : "not-advertised";
    for (const f of ["input.schema", "output.schema", "output.partial", "identity.service"] as const) {
      if (!advertised.has(f)) problems.push(`feature ${f} not in features`);
    }
    if (!found.limits) problems.push("an agent with run personas has no limits");
    const detail = await client.persona(agent, persona);
    if (detail.kind !== "run") problems.push(`GET persona: kind ${detail.kind}`);
    for (const p of checkInputSchema(detail.inputSchema)) problems.push(`inputSchema ${p}`);
    for (const p of checkOutputSchema(detail.outputSchema)) problems.push(`outputSchema ${p}`);
    if (!same(detail.inputSchema, CONFORMANCE_INPUT_SCHEMA)) problems.push("inputSchema is not the suite's");
    if (!same(detail.outputSchema, CONFORMANCE_OUTPUT_SCHEMA)) problems.push("outputSchema is not the suite's");
    return undefined;
  });

  // 2. A run: the echo, the states, and outputs / missing / invalid in every state.
  let answered: AgentRun | null = null;
  await scenario("2", "A typed run succeeds; outputs, missing and invalid in every state", true, async (problems) => {
    const req = base(SCENARIOS.run);
    const { run: created } = await client.submit(req, { idempotencyKey: key("run") });
    if (!created.id) problems.push("no run id");
    if (!(RUN_STATUSES as readonly string[]).includes(created.status))
      problems.push(`created: status ${created.status}`);
    if (["failed", "cancelled", "timed_out"].includes(created.status))
      problems.push(`created: status ${created.status}`);
    checkRun(created, req, problems, "created");
    const run = await wait(created.id);
    checkRun(run, req, problems, "ended");
    if (run.status !== "succeeded") {
      problems.push(`status ${run.status}${run.error ? ` (${run.error.code}: ${run.error.message})` : ""}`);
      return "fail";
    }
    answered = run;
    const output = run.result?.output;
    if (output === undefined) problems.push("result.output missing");
    else {
      for (const p of validateJson(CONFORMANCE_OUTPUT_SCHEMA, output)) problems.push(`result.output ${p}`);
      if (!same(output, run.outputs)) problems.push("outputs differ from result.output");
    }
    if (run.missing.length > 0) problems.push(`missing on a run that succeeded: ${run.missing.join(", ")}`);
    if (run.error !== null) problems.push("error is set on a run that succeeded");
    return undefined;
  });

  // 3. The right answer: needs a real agent (a fake host sets an example value).
  await scenario("3", "The agent's sum is right (a real agent)", false, async (problems) => {
    const run = answered as AgentRun | null;
    if (!run) return "skip";
    const sum = (run.result?.output as { sum?: unknown } | undefined)?.sum;
    if (sum !== CONFORMANCE_SUM) problems.push(`sum is ${JSON.stringify(sum)}, expected ${CONFORMANCE_SUM}`);
    return undefined;
  });

  // 4. Errors.
  await scenario(
    "4",
    "Errors: unknown_agent, invalid_request, invalid_input (with errors), not_found",
    true,
    async (problems) => {
      await expectError(
        "unknown_agent",
        () =>
          client.submit(base(SCENARIOS.probe, { agent: "no-such-agent-conformance" }), {
            idempotencyKey: key("unknown-agent"),
          }),
        "unknown agent",
        problems,
      );
      await expectError(
        "invalid_request",
        () =>
          client.submit(base(SCENARIOS.probe, { persona: "no-such-persona-conformance" }), {
            idempotencyKey: key("unknown-persona"),
          }),
        "unknown persona",
        problems,
      );
      const bad = await expectError(
        "invalid_input",
        () =>
          client.submit(base(SCENARIOS.probe, { input: { numbers: "three" } }), {
            idempotencyKey: key("invalid-input"),
          }),
        "input that does not match the input schema",
        problems,
      );
      if (bad && bad.code === "invalid_input" && bad.errors.length === 0) problems.push("invalid_input without errors");
      await expectError("not_found", () => client.get("run_conformance_does_not_exist"), "unknown run", problems);
      return undefined;
    },
  );

  // 5. Idempotency.
  await scenario("5", "Idempotent resubmit returns the same run; a changed body conflicts", true, async (problems) => {
    const req = base(SCENARIOS.idempotency);
    const k = key("idempotency");
    const first = await client.submit(req, { idempotencyKey: k });
    const again = await client.submit(req, { idempotencyKey: k });
    if (again.run.id !== first.run.id) problems.push(`resubmit gave ${again.run.id}, first was ${first.run.id}`);
    await expectError(
      "idempotency_conflict",
      () => client.submit({ ...req, input: { numbers: [1, 2] } }, { idempotencyKey: k }),
      "same key, other body",
      problems,
    );
    if (!isTerminal(first.run.status)) await client.cancel(first.run.id).catch(() => undefined);
    return undefined;
  });

  // 6. Cancel.
  await scenario(
    "6",
    "Cancel → cancelled, idempotent; outputs, missing, invalid still there",
    true,
    async (problems) => {
      const req = base(SCENARIOS.cancel);
      const { run: created } = await client.submit(req, { idempotencyKey: key("cancel") });
      await client.cancel(created.id);
      const again = await client.cancel(created.id);
      if (again.id !== created.id) problems.push("cancel answered another run");
      const run = await wait(created.id);
      checkRun(run, req, problems, "cancelled");
      if (run.status !== "cancelled" && run.status !== "succeeded")
        problems.push(`status ${run.status} after cancel, expected cancelled`);
      if (run.status === "cancelled" && run.error?.code !== "cancelled")
        problems.push(`error.code ${run.error?.code}, expected cancelled`);
      if (run.status === "cancelled" && run.result !== null) problems.push("result is set on a cancelled run");
      return undefined;
    },
  );

  // 7. Long poll (optional: with --wait).
  await scenario("7", "?wait= long poll answers a run (optional)", false, async (problems) => {
    if (!opts.waitSeconds) return "skip";
    const run = answered as AgentRun | null;
    if (!run) return "skip";
    const { run: again } = await client.get(run.id, { waitSeconds: opts.waitSeconds });
    if (again.id !== run.id || again.status !== run.status) problems.push("the long poll answered another state");
    return undefined;
  });

  const ok = scenarios.every((s) => !s.required || s.status === "pass");
  return { ok, scenarios, features };
}

/** The report as text: one line per scenario, then the features the host advertises. */
export function formatReport(report: ConformanceReport): string {
  const lines = ["Agent Run API conformance", ""];
  for (const s of report.scenarios) {
    lines.push(`${s.status.toUpperCase().padEnd(4)} ${s.id}. ${s.title}${s.required ? "" : " [optional]"}`);
    for (const p of s.problems) lines.push(`       - ${p}`);
  }
  lines.push("", "Features (GET /v1/agents):");
  for (const [f, st] of Object.entries(report.features)) lines.push(`  ${f.padEnd(24)} ${st}`);
  lines.push("", report.ok ? "RESULT: conforming (required scenarios pass)" : "RESULT: NOT conforming");
  return lines.join("\n");
}
