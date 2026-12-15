import { describe, expect, test } from "bun:test";
import { MAX_VALUE_CHARS, toActivity } from "../src/activity.ts";
import { turnState } from "../src/messages.ts";
import type { SandTranscript } from "../src/sand.ts";

const AT = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-01T00:00:02.500Z";

function page(items: any[]): SandTranscript {
  return {
    items: items.map((item, i) => ({ item, firstSeq: i + 1, lastSeq: i + 1, promptId: "prm_1" })),
    lastSeq: items.length,
  } as unknown as SandTranscript;
}
const context = (ended = LATER) => ({
  times: (ids: string[]) => new Map(ids.map((id) => [id, AT])),
  ends: (ids: string[]) => new Map(ids.map((id) => [id, ended])),
});

describe("toActivity", () => {
  test("Sand's item kinds", async () => {
    const out = await toActivity(
      page([
        { kind: "user_message", id: "u", text: "hi" },
        { kind: "reasoning", id: "r", text: "hmm" },
        { kind: "tool_call", id: "a", name: "bash", status: "completed", detail: { type: "shell", command: "ls", cwd: "/w", output: "x", exitCode: 2 } },
        { kind: "tool_call", id: "b", name: "github__get_me", status: "failed", detail: { type: "other", title: "GitHub", input: { q: 1 } }, error: "no tool github__get_me" },
        { kind: "tool_call", id: "c", name: "edit", status: "running", detail: { type: "edit", path: "a.ts", diff: "+1" }, parentItemId: "s" },
        { kind: "subagent", id: "s", agent: "explore", title: "Look", status: "canceled" },
        { kind: "background_job", id: "j", label: "build", status: "running" },
        { kind: "notice", id: "n", text: "Sandbox lost", level: "error" },
        { kind: "something_new", id: "z", whatever: 1 },
        { kind: "assistant_message", id: "m", text: "done" },
      ]),
      context(),
    );
    expect(out.map((entry) => [entry.id, entry.kind, entry.name, entry.status])).toEqual([
      ["a", "tool", "bash", "ok"],
      ["b", "tool", "github__get_me", "error"],
      ["c", "tool", "edit", "running"],
      ["s", "subagent", "explore", "canceled"],
      ["j", "job", "build", "running"],
      ["n", "notice", "error", "error"],
      ["z", "other", "something_new", "ok"],
    ]);
    expect(out[0]).toMatchObject({ input: "ls\n(in /w)", output: "x\n[exit code 2]", durationMs: 2500, turn: "prm_1" });
    expect(out[1]).toMatchObject({ title: "GitHub", input: '{\n  "q": 1\n}', error: "no tool github__get_me" });
    expect(out[2]).toMatchObject({ input: "a.ts", output: "+1", parent: "s", endedAt: null, durationMs: null });
    expect(out[5]).toMatchObject({ error: "Sandbox lost" });
  });

  test("long values are cut; an item first seen ended has no duration", async () => {
    const long = "y".repeat(MAX_VALUE_CHARS + 10);
    const [entry] = await toActivity(page([{ kind: "tool_call", id: "a", name: "fetch", status: "failed", detail: { type: "other", output: long }, error: long }]), context(AT));
    expect(entry!.output!.startsWith("y".repeat(MAX_VALUE_CHARS))).toBe(true);
    expect(entry!.output).toContain("(10 more characters)");
    expect(entry!.error!.length).toBeLessThan(MAX_VALUE_CHARS + 40);
    expect(entry!.durationMs).toBeNull();
  });
});

describe("turnState", () => {
  const base = { items: [], failedPromptId: null, lastSeq: 1 };
  const queued = { id: "p1", author: "user:x", content: "hi", createdAt: AT };
  test("starting while the sandbox starts or the prompt waits; working when it runs", () => {
    expect(turnState({ ...base, open: [{ ...queued, status: "processing" }], sessionStatus: "starting" }, new Map(), "p1").phase).toBe("starting");
    expect(turnState({ ...base, open: [{ ...queued, status: "queued" }], sessionStatus: "idle" }, new Map(), "p1").phase).toBe("starting");
    expect(turnState({ ...base, open: [{ ...queued, status: "processing" }], sessionStatus: "running" }, new Map(), "p1")).toEqual({ phase: "working", promptId: "p1", error: null, stoppedBy: null });
  });
  test("failed with Sand's error, cut; a failed session with no prompt error", () => {
    const failed = turnState({ ...base, open: [], failedPromptId: "p1", failureError: "e".repeat(3000), sessionStatus: "idle" }, new Map(), "p1");
    expect(failed.phase).toBe("failed");
    expect(failed.error!.length).toBe(2048);
    expect(turnState({ ...base, open: [], sessionStatus: "failed" }, new Map(), "p1").error).toBe("Sand's session failed.");
  });
  test("stopped only when the last prompt was stopped", () => {
    const stopped = new Map([["p1", "user:x"]]);
    expect(turnState({ ...base, open: [], sessionStatus: "idle" }, stopped, "p1").phase).toBe("stopped");
    expect(turnState({ ...base, open: [], sessionStatus: "idle" }, stopped, "p2").phase).toBe("idle");
  });
});
