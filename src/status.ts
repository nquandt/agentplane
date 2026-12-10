/**
 * Agent Plane on the platform dashboard (nquandt/platform ADR 0009). Optional: the responder is off unless
 * PLATFORM_STATUS_KEY and PLATFORM_DASHBOARD_IDS are set and the optional package `@number0/iroh` loads; it never
 * throws, and `serve` does not wait for it. The checks report what Agent Plane already knows; they call no other
 * product, so a dashboard that looks does not wake Sand.
 */
import { API_VERSION, REQUIRES } from "./api.ts";
import { startStatusResponder, type Check, type ResponderOptions, type StatusResponder } from "./vendor/platform-status.ts";

export interface StatusInput {
  version: string;
  agents: () => number;
  /** "sand", "fake" or null (no Sand: the conversation paths answer 503). */
  sand: "sand" | "fake" | null;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  loadIroh?: ResponderOptions["loadIroh"];
}

export function statusChecks(input: StatusInput): Check[] {
  return [
    { name: "registry", state: "ok", detail: `${input.agents()} agents` },
    input.sand === "sand"
      ? { name: "conversations", state: "ok", detail: "on Sand" }
      : input.sand === "fake"
        ? { name: "conversations", state: "warn", detail: "on a fake Sand" }
        : { name: "conversations", state: "warn", detail: "no Sand: the conversation paths answer 503" },
  ];
}

export function startPlatformStatus(input: StatusInput): StatusResponder {
  return startStatusResponder({
    product: "agentplane",
    version: input.version,
    api: API_VERSION,
    requires: REQUIRES as unknown as ResponderOptions["requires"],
    checks: () => statusChecks(input),
    ...(input.env ? { env: input.env } : {}),
    log: input.log ?? ((line) => console.error(`agentplane: ${line}`)),
    ...(input.loadIroh ? { loadIroh: input.loadIroh } : {}),
  });
}
