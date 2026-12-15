/**
 * The agent's work in a conversation: the tool calls (and sub-agents, background jobs and notices) of Sand's
 * transcript, for the readers of the conversation (docs/api.md, `Activity`).
 *
 * Sand's items (sand `src/contract/session.ts`, `Item`):
 * - `tool_call`: a tool, with `name`, `status` (running, completed, failed, canceled), `detail` (by `type`: shell,
 *   read, edit, write, search, fetch, other) and `error`. A failed MCP call, such as "no tool github__get_me", is a
 *   `tool_call` with status `failed` and its `error`.
 * - `subagent` and `background_job`: work that the agent started, with a status.
 * - `notice`: a line of Sand's control plane or the harness, for example "Making the sandbox" or an error.
 * - `user_message` and `assistant_message` are messages (messages.ts). `reasoning`, `todo` and `compaction` are not
 *   shown. Each other kind (a kind that a later Sand adds) is an entry of kind `other` with its name only.
 *
 * The values are text, and each is at most `MAX_VALUE_CHARS` characters: a longer value is cut, with a note. Sand's
 * items have no time: `startedAt` is when Agent Plane first saw the item, `endedAt` when it first saw it end. The
 * duration is known only when Agent Plane saw the item while it ran.
 */
import type { SandTranscript } from "./sand.ts";

export type ActivityStatus = "running" | "ok" | "error" | "canceled";

export interface Activity {
  /** Sand's item ID. An entry can come again with the same ID and a higher seq when it changes. */
  id: string;
  seq: number;
  /** The Sand prompt of the turn (the person's message `u_<turn>`); null when Sand does not say. */
  turn: string | null;
  kind: "tool" | "subagent" | "job" | "notice" | "other";
  /** The tool name (for example `github__get_me`), the sub-agent, the job's label, or the notice level. */
  name: string;
  /** A short title from the harness, when there is one. */
  title: string | null;
  status: ActivityStatus;
  /** The item that started this one (a sub-agent's tool call). */
  parent: string | null;
  startedAt: string;
  endedAt: string | null;
  /** Null: not known (Agent Plane did not see the item run). */
  durationMs: number | null;
  /** The arguments, as text. */
  input: string | null;
  /** A short result. */
  output: string | null;
  error: string | null;
}

/** The most characters of one value. */
export const MAX_VALUE_CHARS = 2048;

/** Cut a text to `max` characters, with a note of what was cut. */
export function clip(text: string | null | undefined, max = MAX_VALUE_CHARS): string | null {
  if (text === null || text === undefined) return null;
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… (${text.length - max} more characters)`;
}

/** A value as text: a string as it is, other JSON indented. */
function asText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

const STATUS: Record<string, ActivityStatus> = { running: "running", completed: "ok", failed: "error", canceled: "canceled", cancelled: "canceled" };
const statusOf = (value: unknown): ActivityStatus => (typeof value === "string" ? (STATUS[value] ?? "ok") : "ok");
const str = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

/** The arguments and the result of a tool call, from Sand's `detail` by its type. */
function toolValues(detail: unknown): { input: string | null; output: string | null; title: string | null } {
  if (!detail || typeof detail !== "object") return { input: null, output: null, title: null };
  const d = detail as Record<string, unknown>;
  switch (d.type) {
    case "shell": {
      const exit = typeof d.exitCode === "number" && d.exitCode !== 0 ? `\n[exit code ${d.exitCode}]` : "";
      const output = str(d.output);
      return {
        input: [str(d.command), str(d.cwd) ? `(in ${d.cwd})` : null].filter(Boolean).join("\n") || null,
        output: output || exit ? `${output ?? ""}${exit}`.trim() : null,
        title: null,
      };
    }
    case "read":
    case "write":
      return { input: str(d.path), output: null, title: null };
    case "edit":
      return { input: str(d.path), output: str(d.diff), title: null };
    case "search":
      return { input: str(d.query), output: typeof d.resultCount === "number" ? `${d.resultCount} results` : null, title: null };
    case "fetch":
      return { input: str(d.url), output: null, title: null };
    case "other":
      return { input: asText(d.input), output: asText(d.output), title: str(d.title) };
    default:
      // A detail type that a later Sand adds: its fields as JSON.
      return { input: asText(d), output: null, title: null };
  }
}

/** Kinds that are not work to show: messages (messages.ts) and the agent's own notes. */
const NOT_ACTIVITY = new Set(["user_message", "assistant_message", "reasoning", "todo", "compaction"]);

export interface ActivityContext {
  /** When Agent Plane first saw each item. */
  times: (itemIds: string[]) => Map<string, string> | Promise<Map<string, string>>;
  /** When Agent Plane first saw each item end (it records the time now for an item that it did not see end before). */
  ends: (itemIds: string[]) => Map<string, string> | Promise<Map<string, string>>;
}

/** The work of the agent in a transcript page, in seq order. */
export async function toActivity(transcript: SandTranscript, context: ActivityContext): Promise<Activity[]> {
  const entries = transcript.items.filter((entry) => !NOT_ACTIVITY.has(entry.item.kind));
  if (entries.length === 0) return [];
  const times = await context.times(entries.map((entry) => entry.item.id));
  const ended = entries.filter((entry) => {
    const status = (entry.item as { status?: unknown }).status;
    return entry.item.kind === "notice" || statusOf(status) !== "running";
  });
  const ends = await context.ends(ended.map((entry) => entry.item.id));

  return entries.map((entry) => {
    const item = entry.item as Record<string, unknown> & { kind: string; id: string };
    const startedAt = times.get(item.id)!;
    const endedAt = ends.get(item.id) ?? null;
    const durationMs = endedAt && endedAt !== startedAt ? Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)) : null;
    const base = {
      id: item.id,
      seq: entry.lastSeq,
      turn: entry.promptId ?? null,
      parent: str(item.parentItemId),
      startedAt,
      endedAt,
      durationMs,
    };
    switch (item.kind) {
      case "tool_call": {
        const values = toolValues(item.detail);
        return {
          ...base,
          kind: "tool" as const,
          name: str(item.name) ?? "tool",
          title: clip(values.title, 200),
          status: statusOf(item.status),
          input: clip(values.input),
          output: clip(values.output),
          error: clip(str(item.error)),
        };
      }
      case "subagent":
        return { ...base, kind: "subagent" as const, name: str(item.agent) ?? "sub-agent", title: clip(str(item.title), 200), status: statusOf(item.status), input: null, output: null, error: null };
      case "background_job":
        return { ...base, kind: "job" as const, name: clip(str(item.label), 200) ?? "job", title: null, status: statusOf(item.status), input: null, output: null, error: null };
      case "notice": {
        const error = item.level === "error";
        const text = clip(str(item.text));
        return { ...base, kind: "notice" as const, name: error ? "error" : "info", title: null, status: error ? ("error" as const) : ("ok" as const), input: null, output: error ? null : text, error: error ? text : null };
      }
      default:
        return { ...base, kind: "other" as const, name: item.kind, title: null, status: statusOf(item.status), input: null, output: null, error: null };
    }
  });
}
