// The pure parts of the query cache: how a page of the long poll merges into a conversation's timeline, how a changed
// conversation goes into a list, and which queries may be kept in IndexedDB. No React and no fetch: cache.test.ts.
import type { MessagesPage } from "./api.ts";
import { PERSISTED_RESOURCES } from "./query-keys.ts";
import type { Activity, Conversation, Message, Person, Principal, Question, Turn } from "./types.ts";

/** A conversation as the cache keeps it (`keys.timeline(id)`): all that the long poll brought so far. */
export interface Timeline {
  conversation: Conversation;
  messages: Message[];
  /** The agent's work; an entry that comes again (same ID) replaces the one before. */
  activity: Activity[];
  turn: Turn | null;
  /** The agent's open questions: each page has all of them. */
  questions: Question[];
  /** The `after` of the next poll. */
  cursor: number;
}

/** Messages by ID, in `seq` order: a message that comes again replaces the one before. */
export function mergeMessages(current: readonly Message[], incoming: readonly Message[]): Message[] {
  if (incoming.length === 0) return current as Message[];
  const byId = new Map(current.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/** Activity by ID, in `seq` order: an entry replaces the one before only when its `seq` is not older. */
export function mergeActivity(current: readonly Activity[], incoming: readonly Activity[] | undefined): Activity[] {
  if (!incoming || incoming.length === 0) return current as Activity[];
  const byId = new Map(current.map((a) => [a.id, a]));
  for (const a of incoming) if ((byId.get(a.id)?.seq ?? -1) <= a.seq) byId.set(a.id, a);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/** A page of `GET /v1/conversations/{id}/messages` on top of the timeline (none: the first page). */
export function mergePage(current: Timeline | undefined, page: MessagesPage): Timeline {
  const last = page.messages.at(-1)?.seq ?? 0;
  return {
    conversation: page.conversation,
    messages: mergeMessages(current?.messages ?? [], page.messages),
    activity: mergeActivity(current?.activity ?? [], page.activity),
    turn: page.turn ?? current?.turn ?? null,
    questions: page.questions ?? [],
    cursor: Math.max(current?.cursor ?? 0, Number(page.cursor ?? 0) || 0, last),
  };
}

/** A message that I sent, before the long poll brings it: a message that starts a turn makes the conversation work. */
export function withSentMessage(timeline: Timeline, message: Message): Timeline {
  const c = timeline.conversation;
  return {
    ...timeline,
    messages: mergeMessages(timeline.messages, [message]),
    // A thread's message that does not mention the agent starts no turn (no status).
    conversation: { ...c, status: message.status === "working" ? "working" : c.status, lastActivityAt: message.at },
  };
}

/** The timeline without an answered question: the poll brings the next state. */
export function withoutQuestion(timeline: Timeline, questionId: string): Timeline {
  return { ...timeline, questions: timeline.questions.filter((q) => q.id !== questionId) };
}

/** A conversation in a list (chats, threads) newest activity first, as the server orders it. */
export function upsertConversation(list: readonly Conversation[], conversation: Conversation): Conversation[] {
  const rest = list.filter((c) => c.id !== conversation.id);
  const next = [conversation, ...rest];
  // A stable sort: two with the same time keep their order (the new one first).
  return next.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
}

/** A conversation out of a list (I left the chat). */
export function removeConversation(list: readonly Conversation[], id: string): Conversation[] {
  return list.filter((c) => c.id !== id);
}

/** The conversation with one more member, before the server answers. */
export function withMember(conversation: Conversation, person: Person): Conversation {
  if (conversation.members.some((m) => m.principal === person.principal)) return conversation;
  return { ...conversation, members: [...conversation.members, { principal: person.principal, name: person.name }] };
}

/** The conversation without a member, before the server answers. */
export function withoutMember(conversation: Conversation, principal: Principal): Conversation {
  return { ...conversation, members: conversation.members.filter((m) => m.principal !== principal) };
}

/**
 * The people in an answer: each object with a string `principal` and a `name`. Their names go to `personName`, also
 * for an answer that came from IndexedDB or from `setQueryData`, not only from a fetch.
 */
export function peopleIn(data: unknown, depth = 8): { principal: Principal; name: string }[] {
  const found: { principal: Principal; name: string }[] = [];
  const walk = (value: unknown, left: number) => {
    if (left < 0 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, left - 1);
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.principal === "string" && typeof record.name === "string" && record.name) {
      found.push({ principal: record.principal, name: record.name });
    }
    for (const child of Object.values(record)) if (child !== null && typeof child === "object") walk(child, left - 1);
  };
  walk(data, depth);
  return found;
}

// Property names that hold a secret. Compared in lower case without "_" and "-": "access_token" is "accesstoken".
// Not "tokens": a run's usage counts tokens ("inputTokens"), and that is not a secret.
const SECRET_NAMES = new Set([
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "bearer",
  "authorization",
  "secret",
  "clientsecret",
  "password",
  "apikey",
  "cookie",
  "sastoken",
  "connectionstring",
  "credential",
  "credentials",
]);
const JWT = /^eyJ[\w-]+\.eyJ[\w-]+\.[\w-]*$/;
const BEARER = /^bearer\s/i;

/** True when the value has a secret: a property with a secret's name, a JWT or a bearer header value. */
export function hasSecret(value: unknown, depth = 12): boolean {
  if (depth < 0) return true; // Too deep to check: do not keep it.
  if (typeof value === "string") return JWT.test(value) || BEARER.test(value);
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => hasSecret(item, depth - 1));
  for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_NAMES.has(name.toLowerCase().replace(/[_-]/g, "")) && child !== null && child !== undefined && child !== "") return true;
    if (hasSecret(child, depth - 1)) return true;
  }
  return false;
}

/** What the persistence filter reads of a query (a TanStack `Query` has these). */
export interface PersistCandidate {
  queryKey: readonly unknown[];
  state: { status: string; data: unknown };
}

/**
 * Which queries go to IndexedDB (`shouldDehydrateQuery`): only a successful answer of a known resource, no search of
 * people (only the full list), and nothing that holds a secret or a token. A token never is query data (auth.ts sends
 * it as a header); this filter makes sure of it.
 */
export function shouldPersistQuery(query: PersistCandidate): boolean {
  if (query.state.status !== "success") return false;
  const [resource, ...rest] = query.queryKey;
  if (typeof resource !== "string" || !PERSISTED_RESOURCES.has(resource)) return false;
  if (resource === "people" && rest[0] !== "") return false;
  return !hasSecret(query.state.data);
}
