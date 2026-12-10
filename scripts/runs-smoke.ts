/**
 * An end-to-end check of the run API over HTTP (docs/runs.md): `serve` with dev sign-in and the fake Sand, called as
 * Footing's service of the example registry. CI runs it; locally: `bun scripts/runs-smoke.ts`.
 *
 * Footing's conformance suite (footing `packages/adapters/agent-run-http`) tests the first draft of the contract
 * (a caller's `prompt` and `output.schema`). Platform ADR 0013 amendment 5 moved both into the run persona, so this
 * script stands in for it until Footing's suite follows the new contract.
 */
import { validateJson } from "../src/runs/json-schema.ts";

const PORT = Number(process.env.SMOKE_PORT ?? 18_741);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVICE = { "x-agentplane-principal": "service:00000000-0000-0000-0000-00000000f001", "x-agentplane-roles": "AgentPlane.Invoke" };
const INPUT = { rulePackId: "baseline", repoUrl: "https://github.com/acme/widgets" };

const server = Bun.spawn(["bun", "src/main.ts", "serve"], {
  env: { ...process.env, PORT: String(PORT), AGENTPLANE_DEV_AUTH: "1", AGENTPLANE_FAKE_SAND: "1", AGENTPLANE_FAKE_SAND_DELAY_MS: "50", AGENTPLANE_REGISTRY: "examples/registry", AGENTPLANE_WAKE: "off" },
  stdout: "ignore",
  stderr: "pipe",
});

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
}

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...SERVICE, ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, type: response.headers.get("content-type") ?? "", headers: response.headers, body: (await response.json()) as any };
}

/** Wait until `serve` says that it listens (it reads the registry first), from its log. No polling. */
async function ready() {
  const reader = server.stderr.getReader();
  const decoder = new TextDecoder();
  let log = "";
  while (!log.includes("listening on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`serve stopped:
${log}`);
    log += decoder.decode(value);
  }
  // Keep reading, so that the pipe never fills.
  void (async () => {
    while (!(await reader.read()).done);
  })();
}

try {
  await ready();
  const agents = await call("GET", "/v1/agents");
  check("the service sees footing", agents.body.agents?.map((a: any) => a.id).join() === "footing", agents.body);
  const persona = await call("GET", "/v1/agents/footing/personas/reader");
  check("the reader persona has schemas", Boolean(persona.body.inputSchema && persona.body.outputSchema), persona.body);

  const created = await call("POST", "/v1/runs", { agent: "footing", persona: "reader", input: INPUT, metadata: { scenario: "smoke" } }, { "idempotency-key": "smoke-1" });
  check("POST /v1/runs is 202 with Location", created.status === 202 && created.headers.get("location") === `/v1/runs/${created.body.id}`, created);
  let run = created.body;
  for (let i = 0; i < 5 && !["succeeded", "failed", "cancelled", "timed_out"].includes(run.status); i++) {
    run = (await call("GET", `/v1/runs/${run.id}?wait=10`)).body;
  }
  check("the run succeeds", run.status === "succeeded", run);
  check("the output matches the output schema", validateJson(persona.body.outputSchema, run.result?.output).length === 0, run.result);
  check("the metadata comes back", run.metadata?.scenario === "smoke", run.metadata);
  check("the output tools set every output", JSON.stringify(run.outputs) === JSON.stringify(run.result?.output) && run.missing?.length === 0 && run.invalid?.length === 0, run);

  const again = await call("POST", "/v1/runs", { agent: "footing", persona: "reader", input: INPUT, metadata: { scenario: "smoke" } }, { "idempotency-key": "smoke-1" });
  check("the same key gives the same run", again.body.id === run.id, again.body);
  const conflict = await call("POST", "/v1/runs", { agent: "footing", input: { ...INPUT, branch: "x" } }, { "idempotency-key": "smoke-1" });
  check("another request with the key is idempotency_conflict", conflict.status === 409 && conflict.body.code === "idempotency_conflict", conflict.body);
  const bad = await call("POST", "/v1/runs", { agent: "footing", input: { rulePackId: "x" } }, { "idempotency-key": "smoke-2" });
  check("a bad input is invalid_input (problem+json)", bad.status === 400 && bad.body.code === "invalid_input" && bad.type.startsWith("application/problem+json"), bad);
  const unknown = await call("POST", "/v1/runs", { agent: "nobody", input: {} }, { "idempotency-key": "smoke-3" });
  check("an unknown agent is unknown_agent", unknown.body.code === "unknown_agent", unknown.body);
  check("an ended run states expiresAt", typeof run.expiresAt === "string" && Date.parse(run.expiresAt) - Date.parse(run.finishedAt) === 7 * 86_400_000, run);
  const hook = await call("POST", "/v1/runs", { agent: "footing", input: INPUT, callback: { url: "https://hooks.example/x" } }, { "idempotency-key": "smoke-4" });
  check("a callback with no registered host is invalid_request", hook.status === 400 && hook.body.code === "invalid_request", hook.body);
  const missing = await call("GET", "/v1/runs/run_nope");
  check("an unknown run is not_found", missing.status === 404 && missing.body.code === "not_found", missing.body);
  const cancel = await call("POST", `/v1/runs/${run.id}/cancel`);
  check("cancel of an ended run keeps its end", cancel.status === 202 && cancel.body.status === "succeeded", cancel.body);
  const openapi = await fetch(`${BASE}/v1/openapi.json`);
  check("the OpenAPI document needs no sign-in", openapi.ok);
} finally {
  server.kill();
}
console.log(failures === 0 ? "runs smoke: all checks pass" : `runs smoke: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
