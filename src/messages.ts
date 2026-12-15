/**
 * Sand's transcript as chat messages (docs/api.md, `Message`).
 *
 * - A `user_message` item is a person's message: the author is the item's `author` (the actor of the prompt), with
 *   the name that Agent Plane knows. Its status is the state of its prompt's turn.
 * - An `assistant_message` item is the agent's message.
 * - A prompt that is still in Sand's queue has no item yet. It is a person's message with the ID that its item will
 *   have (`u_<prompt ID>`), status "working", and the seq of the cursor.
 * - Every other item (tool calls, reasoning, to-do lists, sub-agents, notices) is not a message.
 *
 * - In a thread (0.6.0), the people's messages are Agent Plane's (`thread_messages`, src/mention.ts): a message that
 *   mentions the agent is a prompt whose text has the earlier messages, thus its transcript item is not shown
 *   (`hidePrompts`); the stored message is (`threadMessageView`).
 *
 * The answer to `after=<seq>` has the messages with seq > after, and the queued prompts. A message can come again
 * with the same ID and a higher seq (a queued prompt that starts): a client puts each message in its list by ID.
 * The status of a person's message is the state when the answer was made; `Conversation.status` is the state now.
 */
import type { AgentDefinition } from "./registry/schema.ts";
import { userItemId, type SandTranscript } from "./sand.ts";
import type { ConversationStatus, ThreadMessage } from "./store.ts";

export type MessageAuthor =
  | { kind: "person"; principal: string; name: string | null }
  | { kind: "agent"; agentId: string; displayName: string };

export interface Message {
  id: string;
  seq: number;
  at: string;
  author: MessageAuthor;
  /** Markdown. */
  text: string;
  status?: "sending" | "working" | "done" | "failed" | "stopped";
  /** The Sand prompt of the turn: a person's message is `u_<turn>`. Not there when Sand does not say. */
  turn?: string;
}

export interface MessageContext {
  agent: Pick<AgentDefinition, "id" | "displayName">;
  /** The name of each principal, when known. */
  names: (principals: string[]) => Map<string, string | null> | Promise<Map<string, string | null>>;
  /** The time of each item (Agent Plane's first sight of it). */
  times: (itemIds: string[]) => Map<string, string> | Promise<Map<string, string>>;
  /** The time and the sender of each prompt that Agent Plane sent, by Sand prompt ID. */
  receipts: Map<string, { actor: string; createdAt: string }>;
  /** The prompts whose turn a member stopped (Sand prompt IDs). */
  stopped?: ReadonlySet<string>;
  /** The prompts whose person's message comes from Agent Plane's store (a thread's): no message from Sand. */
  hidePrompts?: ReadonlySet<string>;
}

/** The state of the agent's turn, for the status line of a conversation (docs/api.md, `Turn`). */
export interface Turn {
  /**
   * - `starting`: a prompt waits and Sand's session is not running yet (the sandbox starts).
   * - `working`: the agent works on a prompt.
   * - `input`: the agent waits for the answer to its question (`questions` of the messages answer; Sand E6).
   * - `idle`: no prompt is open. `failed`: the last prompt failed. `stopped`: a member stopped the last turn.
   */
  phase: "idle" | "starting" | "working" | "input" | "failed" | "stopped";
  /** The open or last prompt (Sand prompt ID); null when there is none. */
  promptId: string | null;
  /** Why the last turn failed, from Sand (at most 2048 characters). */
  error: string | null;
  /** Who stopped the last turn (`stopped`). */
  stoppedBy: string | null;
  /** `input`: Sand parked the session (E8a): its sandbox is stopped, and the answer starts it again. */
  parked?: true;
}

const ERROR_CHARS = 2048;

export function turnState(transcript: SandTranscript, stopped: ReadonlyMap<string, string>, lastPromptId: string | null, waiting = false): Turn {
  const processing = transcript.open.find((prompt) => prompt.status === "processing");
  if (transcript.open.length > 0 && waiting) {
    // A parked session is `paused` in Sand: the agent waits for an answer, the sandbox does not start.
    return { phase: "input", promptId: (processing ?? transcript.open[0]!).id, error: null, stoppedBy: null, ...(transcript.parked ? { parked: true as const } : {}) };
  }
  if (transcript.open.length > 0) {
    const sandboxStarting = ["starting", "moving", "paused"].includes(transcript.sessionStatus);
    return { phase: processing && !sandboxStarting ? "working" : "starting", promptId: (processing ?? transcript.open[0]!).id, error: null, stoppedBy: null };
  }
  if (transcript.failedPromptId || transcript.sessionStatus === "failed") {
    const error = transcript.failureError ?? (transcript.sessionStatus === "failed" ? "Sand's session failed." : null);
    return { phase: "failed", promptId: transcript.failedPromptId, error: error ? error.slice(0, ERROR_CHARS) : "The turn failed.", stoppedBy: null };
  }
  if (lastPromptId && stopped.has(lastPromptId)) return { phase: "stopped", promptId: lastPromptId, error: null, stoppedBy: stopped.get(lastPromptId)! };
  return { phase: "idle", promptId: lastPromptId, error: null, stoppedBy: null };
}

/** The state of the agent's turn in the conversation. */
export function conversationStatus(transcript: SandTranscript): ConversationStatus {
  if (transcript.open.length > 0) return "working";
  if (transcript.failedPromptId || transcript.sessionStatus === "failed") return "failed";
  return "idle";
}

export function promptStatus(transcript: SandTranscript, promptId: string | undefined | null, stopped?: ReadonlySet<string>): Message["status"] {
  if (!promptId) return "done";
  if (transcript.open.some((prompt) => prompt.id === promptId)) return "working";
  if (transcript.failedPromptId === promptId) return "failed";
  if (stopped?.has(promptId)) return "stopped";
  return "done";
}

/** The messages of a transcript page, in seq order. */
export async function toMessages(transcript: SandTranscript, context: MessageContext): Promise<Message[]> {
  const people = new Set<string>();
  for (const entry of transcript.items) {
    if (entry.item.kind === "user_message") {
      const author = (entry.item as { author?: string }).author ?? context.receipts.get(entry.promptId ?? "")?.actor;
      if (author) people.add(author);
    }
  }
  for (const prompt of transcript.open) people.add(prompt.author);
  const names = await context.names([...people]);
  const hidden = (entry: SandTranscript["items"][number]) => {
    const promptId = (entry.item as { promptId?: string }).promptId ?? entry.promptId;
    return entry.item.kind === "user_message" && !!promptId && !!context.hidePrompts?.has(promptId);
  };
  const kept = transcript.items.filter((entry) => (entry.item.kind === "user_message" || entry.item.kind === "assistant_message") && !hidden(entry));
  const times = await context.times(kept.map((entry) => entry.item.id));

  const messages: Message[] = [];
  const seen = new Set<string>();
  for (const entry of kept) {
    const item = entry.item as { kind: string; id: string; text?: unknown; author?: string; promptId?: string };
    const text = typeof item.text === "string" ? item.text : "";
    seen.add(item.id);
    if (item.kind === "user_message") {
      const promptId = item.promptId ?? entry.promptId ?? null;
      const receipt = promptId ? context.receipts.get(promptId) : undefined;
      const principal = item.author ?? receipt?.actor ?? "unknown";
      messages.push({
        id: item.id,
        seq: entry.lastSeq,
        at: receipt?.createdAt ?? times.get(item.id)!,
        author: { kind: "person", principal, name: names.get(principal) ?? null },
        text,
        status: promptStatus(transcript, promptId, context.stopped),
        ...(promptId ? { turn: promptId } : {}),
      });
    } else {
      messages.push({
        id: item.id,
        seq: entry.lastSeq,
        at: times.get(item.id)!,
        author: { kind: "agent", agentId: context.agent.id, displayName: context.agent.displayName },
        text,
        ...(entry.promptId ? { turn: entry.promptId } : {}),
      });
    }
  }
  // The queued prompts: no item yet.
  for (const prompt of transcript.open) {
    const id = userItemId(prompt.id);
    // A prompt in progress has its item; an older one is not in a page after its seq.
    if (prompt.status !== "queued" || seen.has(id) || context.hidePrompts?.has(prompt.id)) continue;
    const receipt = context.receipts.get(prompt.id);
    messages.push({
      id,
      seq: transcript.lastSeq,
      at: receipt?.createdAt ?? prompt.createdAt,
      author: { kind: "person", principal: prompt.author, name: names.get(prompt.author) ?? null },
      text: prompt.content,
      status: "working",
      turn: prompt.id,
    });
  }
  return messages.sort((a, b) => a.seq - b.seq);
}

/**
 * A person's message of a thread from Agent Plane's store. One that mentions the agent has the ID of its prompt's
 * transcript item (`u_<prompt ID>`), its turn and the turn's status; one that does not has its own ID and no status.
 */
export function threadMessageView(
  message: ThreadMessage,
  name: string | null,
  transcript?: SandTranscript,
  stopped?: ReadonlySet<string>,
): Message {
  const promptId = message.sandPromptId;
  return {
    id: promptId ? userItemId(promptId) : message.id,
    seq: message.seq,
    at: message.createdAt,
    author: { kind: "person", principal: message.actor, name },
    text: message.content,
    ...(promptId ? { status: transcript ? promptStatus(transcript, promptId, stopped) : "working", turn: promptId } : {}),
  };
}
