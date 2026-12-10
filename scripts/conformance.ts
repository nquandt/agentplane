/**
 * Footing's Agent Run API conformance suite (vendor/footing, pinned in vendor/footing/PIN) against `serve` with dev
 * sign-in and the fake Sand. CI runs it; locally: `bun scripts/conformance.ts`. Exit 0 when every required scenario
 * passes.
 *
 * It makes a registry of the suite's agent (`conformance`, run persona `sum`), from the suite's registry files, starts
 * `serve` on it, then runs `bun run conformance` (the vendored CLI) as the agent's invoking service.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { CONFORMANCE_SERVICE, conformanceRegistry } from "./conformance-registry.ts";

const PORT = Number(process.env.CONFORMANCE_PORT ?? 18_742);
const ROOT = join(import.meta.dir, "..");
const registry = conformanceRegistry();

const server = Bun.spawn(["bun", "src/main.ts", "serve"], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    AGENTPLANE_DEV_AUTH: "1",
    AGENTPLANE_FAKE_SAND: "1",
    AGENTPLANE_FAKE_SAND_DELAY_MS: "50",
    AGENTPLANE_REGISTRY: registry,
    AGENTPLANE_WAKE: "off",
  },
  stdout: "ignore",
  stderr: "pipe",
});

/** Wait until `serve` says that it listens (it reads the registry first), from its log. No polling. */
async function ready() {
  const reader = server.stderr.getReader();
  const decoder = new TextDecoder();
  let log = "";
  while (!log.includes("listening on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`serve stopped:\n${log}`);
    log += decoder.decode(value);
  }
  // Keep reading, so that the pipe never fills.
  void (async () => {
    while (!(await reader.read()).done);
  })();
}

let code = 1;
try {
  await ready();
  const suite = Bun.spawn(
    [
      "bun",
      "run",
      "conformance",
      "--base-url",
      `http://127.0.0.1:${PORT}`,
      "--header",
      `x-agentplane-principal: ${CONFORMANCE_SERVICE}`,
      "--header",
      "x-agentplane-roles: AgentPlane.Invoke",
      "--wait",
      "10",
      "--run-timeout",
      "60",
    ],
    { cwd: ROOT, env: { ...process.env, AGENT_RUN_TOKEN: "" }, stdout: "inherit", stderr: "inherit" },
  );
  code = await suite.exited;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
} finally {
  server.kill();
  rmSync(registry, { recursive: true, force: true });
}
process.exit(code);
