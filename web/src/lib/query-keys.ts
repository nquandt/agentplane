// The query keys of the TanStack Query cache: one builder for each resource of docs/api.md. A key starts with its
// resource, so that `invalidateQueries({ queryKey: keys.chats() })` reaches every query of that resource, and the
// persistence filter (cache.ts, `shouldPersistQuery`) can allow a resource by its first part.
import type { Principal } from "./types.ts";

export const keys = {
  /** `GET /v1/me`. */
  me: () => ["me"] as const,
  /** `GET /v1/people?q=`: one entry for each search text. */
  people: (q = "") => ["people", q.trim()] as const,
  /** `GET /v1/agents`: the agents that this person may invoke (the catalog of the new-chat dialog). */
  agents: () => ["agents"] as const,
  /** `GET /v1/directory`: every agent, with "can invoke". */
  directory: () => ["directory"] as const,
  /** Everything of one agent: its page, its access and its run personas. */
  agentAll: (agentId: string) => ["agent", agentId] as const,
  /** `GET /v1/agents/{id}`. */
  agent: (agentId: string) => ["agent", agentId, "detail"] as const,
  /** `GET /v1/agents/{id}/access`. */
  access: (agentId: string) => ["agent", agentId, "access"] as const,
  /** `GET /v1/agents/{id}/personas/{persona}`: a run persona with its schemas. */
  runPersona: (agentId: string, persona: string) => ["agent", agentId, "run-persona", persona] as const,
  /** `GET /v1/runs/{id}`: the run detail; the live view writes each new state here. */
  run: (runId: string) => ["run", runId] as const,
  /** `GET /v1/chats`. */
  chats: () => ["chats"] as const,
  /** `GET /v1/rooms`. */
  rooms: () => ["rooms"] as const,
  /** `GET /v1/rooms/{team}/threads`. */
  threads: (team: string) => ["threads", team] as const,
  /** Every thread list. */
  allThreads: () => ["threads"] as const,
  /** Everything of one conversation: its timeline and its preview. */
  conversationAll: (id: string) => ["conversation", id] as const,
  /** The timeline of a conversation (messages, activity, turn, questions, cursor); the long poll writes into it. */
  timeline: (id: string) => ["conversation", id, "timeline"] as const,
  /** The first message and the number of replies of a thread, for its card in the channel; again on new activity. */
  preview: (id: string, lastActivityAt: string) => ["conversation", id, "preview", lastActivityAt] as const,
};

/** The first parts of the keys that the cache may keep in IndexedDB (cache.ts, `shouldPersistQuery`). */
export const PERSISTED_RESOURCES: ReadonlySet<string> = new Set([
  "me",
  "people",
  "agents",
  "directory",
  "agent",
  "run",
  "chats",
  "rooms",
  "threads",
  "conversation",
]);

/** The IndexedDB key of one person's cache: each person (also each dev person of a tab) has their own. */
export function persistKey(user: Principal | string): string {
  return `agentplane.query.${user}`;
}

/** The buster of the persisted cache: a new app version or another person throws the stored cache away. */
export function cacheBuster(appVersion: string, user: Principal | string): string {
  return `${appVersion}:${user}`;
}
