/**
 * A registry of Footing's conformance agent (`conformance`, run persona `sum`), from the suite's registry files in
 * vendor/footing (pinned in vendor/footing/PIN), with the example pools. For scripts/conformance.ts and the tests.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
  // The suite's conformance.yaml (footing 27ef4fe) names the persona files from agents/ (`conformance/sum/...`);
  // Agent Plane reads them from agents/<agent id>/ (docs/runs.md), so the paths lose the agent's folder here.
  const yaml = join(registry, "agents", "conformance.yaml");
  writeFileSync(yaml, readFileSync(yaml, "utf8").replaceAll(": conformance/sum/", ": sum/"));
  return registry;
}
