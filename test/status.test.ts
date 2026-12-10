import { expect, test } from "bun:test";
import { startPlatformStatus, statusChecks } from "../src/status.ts";

const quiet = () => {};

test("the platform status is off without its settings, and does not throw", async () => {
  const status = startPlatformStatus({ version: "0.4.1", agents: () => 3, sand: "sand", env: {}, log: quiet });
  await status.ready;
  expect(status.state).toBe("off");
});

test("the platform status is off when iroh cannot load", async () => {
  const status = startPlatformStatus({
    version: "0.4.1",
    agents: () => 3,
    sand: "sand",
    env: { PLATFORM_STATUS_KEY: "1".repeat(64), PLATFORM_DASHBOARD_IDS: "2".repeat(64) },
    log: quiet,
    loadIroh: () => Promise.reject(new Error("no native module")),
  });
  await status.ready;
  expect(status.state).toBe("off");
  expect(status.reason).toContain("no native module");
});

test("the checks use only what Agent Plane knows", () => {
  expect(statusChecks({ version: "0.4.1", agents: () => 2, sand: null })).toEqual([
    { name: "registry", state: "ok", detail: "2 agents" },
    { name: "conversations", state: "warn", detail: "no Sand: the conversation paths answer 503" },
  ]);
  expect(statusChecks({ version: "0.4.1", agents: () => 2, sand: "sand" })[1]!.state).toBe("ok");
});
