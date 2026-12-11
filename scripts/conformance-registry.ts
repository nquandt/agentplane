/**
 * A registry of Footing's conformance agent (`conformance`, run persona `sum`), from the suite's registry files in
 * vendor/footing (pinned in vendor/footing/PIN), with the example pools. For scripts/conformance.ts and the tests.
 */
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
export const CONFORMANCE_SUITE_REGISTRY = join(ROOT, "vendor", "footing", "agent-run-contract", "conformance", "registry");
/** In `invoke.services` of the suite's conformance.yaml. */
export const CONFORMANCE_SERVICE = "service:00000000-0000-0000-0000-00000000f001";

/** Write the registry in a new temporary folder and return the folder. */
export function conformanceRegistry(): string {
  const registry = mkdtempSync(join(tmpdir(), "agentplane-conformance-"));
  cpSync(join(CONFORMANCE_SUITE_REGISTRY, "agents"), join(registry, "agents"), { recursive: true });
  cpSync(join(ROOT, "examples", "registry", "pools.yaml"), join(registry, "pools.yaml"));
  // The suite's conformance.yaml names the persona files from agents/<agent id>/ (`sum/...`), as Agent Plane reads them
  // (docs/runs.md), so the registry files are used as they are.
  return registry;
}
