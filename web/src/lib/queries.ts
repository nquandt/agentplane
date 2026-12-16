// The queries and mutations of the app: each fetch of docs/api.md is here, with its key from query-keys.ts. The route
// loaders (router.tsx) call `ensureQueryData` with the same options, so a page that was open once shows at once.
import { queryOptions, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api, newRequestId } from "./api.ts";
import {
  mergePage,
  removeConversation,
  upsertConversation,
  withMember,
  withoutMember,
  withoutQuestion,
  withSentMessage,
  type Timeline,
} from "./cache.ts";
import { keys } from "./query-keys.ts";
import type { Conversation, Person, Principal, RunView } from "./types.ts";

export const meQuery = () => queryOptions({ queryKey: keys.me(), queryFn: api.me, staleTime: 5 * 60_000 });

export const peopleQuery = (q = "") => queryOptions({ queryKey: keys.people(q), queryFn: () => api.people(q.trim()) });

/** The agents that this person may invoke; the shell and the new-chat dialog read it. */
export const agentsQuery = () => queryOptions({ queryKey: keys.agents(), queryFn: api.agents, refetchInterval: 60_000 });

export const directoryQuery = () => queryOptions({ queryKey: keys.directory(), queryFn: api.directory, refetchInterval: 60_000 });

export const agentQuery = (agentId: string) =>
  queryOptions({ queryKey: keys.agent(agentId), queryFn: () => api.agent(agentId), refetchInterval: 60_000 });

export const accessQuery = (agentId: string) => queryOptions({ queryKey: keys.access(agentId), queryFn: () => api.access(agentId) });

export const runPersonaQuery = (agentId: string, persona: string) =>
  queryOptions({ queryKey: keys.runPersona(agentId, persona), queryFn: () => api.runPersona(agentId, persona) });

/** A run; the live view (run-form.tsx) writes each state of its long poll here. */
export const runQuery = (runId: string) => queryOptions({ queryKey: keys.run(runId), queryFn: () => api.run(runId, 0) });

export const chatsQuery = () => queryOptions({ queryKey: keys.chats(), queryFn: api.chats, refetchInterval: 5000 });

export const roomsQuery = () => queryOptions({ queryKey: keys.rooms(), queryFn: api.rooms, refetchInterval: 30_000 });

export const threadsQuery = (team: string) =>
  queryOptions({ queryKey: keys.threads(team), queryFn: () => api.threads(team), refetchInterval: 10_000 });

/**
 * The timeline of a conversation. The fetch reads it from the start; while the conversation is open, the long poll
 * (conversation.tsx) adds each page with `mergePage`, so the cache does not go stale and is not fetched again.
 */
export const timelineQuery = (id: string) =>
  queryOptions({
    queryKey: keys.timeline(id),
    queryFn: async ({ signal }) => mergePage(undefined, await api.messages(id, 0, 0, signal)),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });

/** The card of a thread in its channel: the first message and the number of replies. Again on new activity. */
export const previewQuery = (thread: Conversation) =>
  queryOptions({
    queryKey: keys.preview(thread.id, thread.lastActivityAt),
    queryFn: async ({ signal }) => {
      const page = await api.messages(thread.id, 0, 0, signal);
      return { first: page.messages[0] ?? null, replies: Math.max(0, page.messages.length - 1) };
    },
    staleTime: Number.POSITIVE_INFINITY,
  });

/** A changed conversation goes into the lists that show it: the chat list or its room's thread list. */
export function putConversation(qc: QueryClient, conversation: Conversation): void {
  qc.setQueryData<Timeline>(keys.timeline(conversation.id), (t) => (t ? { ...t, conversation } : t));
  const list = conversation.kind === "chat" ? keys.chats() : keys.threads(conversation.team);
  qc.setQueryData<Conversation[]>(list, (current) => (current ? upsertConversation(current, conversation) : current));
}

/** The lists read again from the server (the order and the status of the others). */
export function invalidateLists(qc: QueryClient, conversation?: Pick<Conversation, "kind" | "team">): Promise<void> {
  if (!conversation) {
    return Promise.all([qc.invalidateQueries({ queryKey: keys.chats() }), qc.invalidateQueries({ queryKey: keys.allThreads() })]).then(() => {});
  }
  return qc.invalidateQueries({ queryKey: conversation.kind === "chat" ? keys.chats() : keys.threads(conversation.team) });
}

/** A new chat: the answer goes into the chat list at once, and its timeline loads with the next page. */
export function useCreateChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.createChat,
    onSuccess: ({ conversation }) => putConversation(qc, conversation),
    onSettled: () => invalidateLists(qc, { kind: "chat", team: "" }),
  });
}

/** A new thread of a room. */
export function useCreateThread(team: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof api.createThread>[1]) => api.createThread(team, input),
    onSuccess: ({ conversation }) => putConversation(qc, conversation),
    onSettled: () => invalidateLists(qc, { kind: "thread", team }),
  });
}

/**
 * A message in a conversation. The view shows it as "Sending…" until the answer (and as failed, with Retry, on an
 * error); the answer goes into the timeline and the lists.
 */
export function useSendMessage(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ text, clientRequestId }: { text: string; clientRequestId: string }) => api.send(id, text, clientRequestId),
    onSuccess: ({ message }) => {
      const timeline = qc.setQueryData<Timeline>(keys.timeline(id), (t) => (t ? withSentMessage(t, message) : t));
      if (timeline) putConversation(qc, timeline.conversation);
    },
    onSettled: () => {
      const conversation = qc.getQueryData<Timeline>(keys.timeline(id))?.conversation;
      return invalidateLists(qc, conversation);
    },
  });
}

/** Stop the agent's turn; the long poll brings the stopped state. */
export function useInterrupt(id: string) {
  return useMutation({ mutationFn: () => api.interrupt(id, newRequestId()) });
}

/**
 * The answer to an agent's question. The card goes when the server takes the answer (not before: on a refusal the card
 * stays with its error and the person's answer); the poll brings the next state.
 */
export function useAnswerQuestion(conversationId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ questionId, body }: { questionId: string; body: Parameters<typeof api.answer>[2] }) => api.answer(conversationId, questionId, body),
    onSuccess: (_answer, { questionId }) =>
      qc.setQueryData<Timeline>(keys.timeline(conversationId), (t) => (t ? withoutQuestion(t, questionId) : t)),
  });
}

/** Add or remove a member of a chat: the member list changes at once and comes back on an error. */
export function useMemberChange(conversation: Conversation, me: Principal | null) {
  const qc = useQueryClient();
  const id = conversation.id;
  return useMutation({
    mutationFn: ({ add, remove }: { add?: Person; remove?: Principal }) =>
      add ? api.addMember(id, add.principal) : api.removeMember(id, remove!),
    onMutate: async ({ add, remove }) => {
      await qc.cancelQueries({ queryKey: keys.chats() });
      const timeline = qc.getQueryData<Timeline>(keys.timeline(id));
      const chats = qc.getQueryData<Conversation[]>(keys.chats());
      const current = timeline?.conversation ?? conversation;
      const next = add ? withMember(current, add) : withoutMember(current, remove!);
      if (timeline) qc.setQueryData<Timeline>(keys.timeline(id), { ...timeline, conversation: next });
      if (chats) {
        // I left the chat: it is no longer in my list.
        qc.setQueryData<Conversation[]>(keys.chats(), remove && remove === me ? removeConversation(chats, id) : chats.map((c) => (c.id === id ? next : c)));
      }
      return { timeline, chats };
    },
    onError: (_error, _vars, context) => {
      if (context?.timeline) qc.setQueryData<Timeline>(keys.timeline(id), (t) => (t ? { ...t, conversation: context.timeline!.conversation } : t));
      if (context?.chats) qc.setQueryData(keys.chats(), context.chats);
    },
    onSuccess: (answer, { remove }) => {
      if (remove && remove === me) return;
      putConversation(qc, answer);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: keys.chats() }),
  });
}

/** Start a run of a run persona: the run goes into the cache, where its live view reads it. */
export function useStartRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: Record<string, unknown>; key: string }) => api.startRun(body, key),
    onSuccess: (run) => qc.setQueryData<RunView>(keys.run(run.id), run),
  });
}

/** Answer an open question of a run: the answer is the run's new state (the question leaves it). */
export function useAnswerRunQuestion(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ questionId, body }: { questionId: string; body: Parameters<typeof api.answerRun>[2] }) => api.answerRun(runId, questionId, body),
    onSuccess: (run) => qc.setQueryData<RunView>(keys.run(run.id), run),
  });
}

/** Cancel a run: the answer is its new state. */
export function useCancelRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (runId: string) => api.cancelRun(runId),
    onSuccess: (run) => qc.setQueryData<RunView>(keys.run(run.id), run),
  });
}
