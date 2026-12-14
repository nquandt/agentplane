import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { AlertCircle, ArrowLeft, AtSign, CircleStop, Hash, RotateCw, SearchX, UsersRound } from "lucide-react";
import { ApiError, api, newRequestId } from "@/lib/api.ts";
import { dayLabel, messageTime, teamLabel } from "@/lib/format.ts";
import { personName, refreshLists, rememberPeople, useIdentity, whenVisible } from "@/lib/hooks.ts";
import { Markdown } from "@/lib/markdown.tsx";
import type { Activity, Conversation, Message, Question, Turn } from "@/lib/types.ts";
import { ActivityRow } from "./activity.tsx";
import { CopyButton } from "./copy-button.tsx";
import { useApp } from "./app-context.tsx";
import { Composer } from "./composer.tsx";
import { MembersDialog } from "./members-dialog.tsx";
import { QuestionCard } from "./question-card.tsx";
import { AgentAvatar, Empty, PersonAvatar, VisibilityBadge, cx } from "./ui.tsx";

interface Pending {
  clientRequestId: string;
  text: string;
  at: string;
  /** The cursor when it was sent: a message of mine after it with the same text is this one. */
  after: number;
  failed?: string;
}

const LONG_POLL_SECONDS = 20;

/** The messages of one conversation, with a long poll while it is open. */
function useConversation(id: string) {
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [turn, setTurn] = useState<Turn | null>(null);
  // The agent's open questions: each page has all of them.
  const [questions, setQuestions] = useState<Question[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [missing, setMissing] = useState(false);
  const [offline, setOffline] = useState(false);
  const cursorRef = useRef(0);

  const merge = useCallback((incoming: Message[]) => {
    if (incoming.length === 0) return;
    setMessages((current) => {
      const byId = new Map(current.map((m) => [m.id, m]));
      for (const m of incoming) byId.set(m.id, m);
      return [...byId.values()].sort((a, b) => a.seq - b.seq);
    });
    for (const m of incoming) if (m.author.kind === "person") rememberPeople([m.author]);
  }, []);

  /** The agent's work: an entry that comes again (same ID) replaces the one before. */
  const mergeActivity = useCallback((incoming: Activity[] | undefined) => {
    if (!incoming || incoming.length === 0) return;
    setActivity((current) => {
      const byId = new Map(current.map((a) => [a.id, a]));
      for (const a of incoming) if ((byId.get(a.id)?.seq ?? -1) <= a.seq) byId.set(a.id, a);
      return [...byId.values()].sort((a, b) => a.seq - b.seq);
    });
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    setConversation(null);
    setMessages([]);
    setActivity([]);
    setTurn(null);
    setQuestions([]);
    setLoaded(false);
    setMissing(false);
    cursorRef.current = 0;
    (async () => {
      let wait = 0;
      let lastStatus: string | null = null;
      while (!abort.signal.aborted) {
        // A hidden tab waits: no long poll keeps Agent Plane up. When it is shown, the next poll answers at once.
        if (document.hidden) {
          await whenVisible(abort.signal);
          wait = 0;
          if (abort.signal.aborted) return;
        }
        try {
          const page = await api.messages(id, cursorRef.current, wait, abort.signal);
          if (abort.signal.aborted) return;
          merge(page.messages);
          mergeActivity(page.activity);
          if (page.turn) setTurn(page.turn);
          setQuestions(page.questions ?? []);
          // New messages or a new turn state: the list panes show the activity and the status too.
          if (wait > 0 && (page.messages.length > 0 || page.conversation.status !== lastStatus)) refreshLists();
          lastStatus = page.conversation.status;
          const last = page.messages.at(-1)?.seq ?? 0;
          cursorRef.current = Math.max(cursorRef.current, Number(page.cursor ?? 0) || 0, last);
          setConversation(page.conversation);
          rememberPeople([...page.conversation.members, ...page.conversation.actors, page.conversation.createdBy]);
          setLoaded(true);
          setOffline(false);
          wait = LONG_POLL_SECONDS;
        } catch (err) {
          if (abort.signal.aborted) return;
          if (err instanceof ApiError && err.status === 404) {
            setMissing(true);
            return;
          }
          setOffline(true);
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    })();
    return () => abort.abort();
  }, [id, merge, mergeActivity]);

  return { conversation, setConversation, messages, activity, turn, questions, setQuestions, merge, loaded, missing, offline, cursorRef };
}

export function ConversationView({ id, back }: { id: string; back?: { to: string; params?: Record<string, string>; label: string } }) {
  const me = useIdentity();
  const { agentName } = useApp();
  const { conversation, setConversation, messages, activity, turn, questions, setQuestions, merge, loaded, missing, offline, cursorRef } = useConversation(id);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending[]>([]);
  const [showMembers, setShowMembers] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => setPending([]), [id]);

  const stop = useCallback(async () => {
    setStopping(true);
    setStopError(null);
    try {
      await api.interrupt(id, newRequestId());
    } catch (err) {
      setStopError(err instanceof Error ? err.message : String(err));
    } finally {
      setStopping(false);
    }
  }, [id]);

  const send = useCallback(
    async (text: string, retry?: Pending) => {
      const item: Pending = retry ? { ...retry, failed: undefined } : { clientRequestId: newRequestId(), text, at: new Date().toISOString(), after: cursorRef.current };
      setPending((list) => (retry ? list.map((p) => (p.clientRequestId === item.clientRequestId ? item : p)) : [...list, item]));
      stick.current = true;
      try {
        const { message } = await api.send(id, item.text, item.clientRequestId);
        merge([message]);
        setPending((list) => list.filter((p) => p.clientRequestId !== item.clientRequestId));
        // A thread's message that does not mention the agent starts no turn (no status).
        setConversation((c) => (c ? { ...c, status: message.status === "working" ? "working" : c.status, lastActivityAt: message.at } : c));
        setStopError(null);
        refreshLists();
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        setPending((list) => list.map((p) => (p.clientRequestId === item.clientRequestId ? { ...p, failed: reason } : p)));
      }
    },
    [id, merge, setConversation, cursorRef],
  );

  // A pending message that the long poll already brought back is not shown twice.
  const visiblePending = pending.filter(
    (p) => p.failed || !messages.some((m) => m.seq > p.after && m.author.kind === "person" && m.author.principal === me.principal && m.text === p.text),
  );

  const working = conversation?.status === "working";
  // "starting": Sand's sandbox starts, or the prompt waits in the queue.
  const starting = working && turn?.phase === "starting";
  // "input": the agent asked a question and waits for the answer.
  const waiting = working && turn?.phase === "input" && questions.length > 0;
  const rows = useMemo(() => groupRows(messages, activity), [messages, activity]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [rows, visiblePending.length, working, loaded]);

  if (missing) {
    return (
      <Empty icon={<SearchX className="size-7" />} title="This conversation is not available">
        It does not exist, or you cannot read it. A private chat is visible only to its members.
      </Empty>
    );
  }

  const isChat = conversation?.kind === "chat";
  const agentDisplay = conversation ? agentName(conversation.agentId) : "";
  const canManage = isChat && conversation.members.some((m) => m.principal === me.principal);
  // Who can write can stop (a chat's members; in a thread, the people who can invoke the agent: the server checks).
  const canStop = !!conversation && (!isChat || canManage);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-app">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line bg-pane px-3 md:px-5">
        {back && (
          <Link to={back.to} params={back.params} className="-ml-1 inline-flex size-8 items-center justify-center rounded-md text-fg-2 hover:bg-hover md:hidden" aria-label={back.label}>
            <ArrowLeft className="size-4" />
          </Link>
        )}
        {conversation ? (
          <>
            <Link to="/agents/$id" params={{ id: conversation.agentId }} title={`About ${agentDisplay}`} data-testid="agent-avatar-link">
              <AgentAvatar name={agentDisplay} id={conversation.agentId} />
            </Link>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-[15px] font-semibold" data-testid="conversation-title">{conversation.title}</h1>
                <VisibilityBadge visibility={conversation.visibility} />
              </div>
              <div className="flex items-center gap-1 truncate text-[12px] text-fg-2">
                {conversation.kind === "thread" ? (
                  <>
                    <Hash className="size-3" /> {teamLabel(conversation.team)} › General ·
                  </>
                ) : null}
                <Link to="/agents/$id" params={{ id: conversation.agentId }} className="hover:text-accent-text hover:underline" data-testid="agent-name-link">
                  {conversation.kind === "thread" ? `@${agentDisplay}` : agentDisplay}
                </Link>
                {conversation.persona && <span className="text-fg-3">· {conversation.persona}</span>}
                {working && <span className="ml-1 text-accent-text" data-testid="turn-phase">· {waiting ? "waiting for your answer" : starting ? "starting the sandbox…" : "working…"}</span>}
              </div>
            </div>
            {isChat ? (
              <button
                onClick={() => setShowMembers(true)}
                className="flex items-center gap-1.5 rounded-md px-2 py-1 hover:bg-hover"
                aria-label="Members"
                data-testid="members-button"
              >
                <span className="hidden -space-x-1.5 sm:flex">
                  {conversation.members.slice(0, 3).map((m) => (
                    <PersonAvatar key={m.principal} name={personName(m)} id={m.principal} size="sm" ring />
                  ))}
                </span>
                <span className="flex items-center gap-1 text-[13px] font-medium text-fg-2">
                  <UsersRound className="size-4" />
                  {conversation.members.length}
                </span>
              </button>
            ) : (
              <span className="hidden text-[12px] text-fg-3 sm:block">{conversation.actors.length} in thread</span>
            )}
          </>
        ) : (
          <div className="h-4 w-48 animate-pulse rounded bg-hover" />
        )}
      </header>

      {offline && (
        <div className="flex items-center gap-2 bg-danger-soft px-5 py-1.5 text-[12px] text-danger">
          <AlertCircle className="size-3.5" /> Connection lost. Trying again…
        </div>
      )}

      <div
        ref={scroller}
        className="scroll-thin relative min-h-0 flex-1 overflow-y-auto"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        data-testid="messages"
      >
        <div className="mx-auto flex max-w-4xl flex-col px-3 pb-4 pt-2 md:px-6">
          {conversation && loaded && <ConversationIntro conversation={conversation} agentDisplay={agentDisplay} />}
          {rows.map((row) =>
            row.kind === "day" ? (
              <DaySeparator key={row.key} label={row.label} />
            ) : row.kind === "activity" ? (
              <ActivityRow key={row.key} entries={row.entries} live={working && row.last} />
            ) : (
              <MessageRow key={row.message.id} message={row.message} first={row.first} mine={row.message.author.kind === "person" && row.message.author.principal === me.principal} working={working} />
            ),
          )}
          {visiblePending.map((p) => (
            <MyBubble key={p.clientRequestId} text={p.text} at={p.at} first status={p.failed ? "failed" : "sending"} error={p.failed} onRetry={() => void send(p.text, p)} />
          ))}
          {conversation &&
            working &&
            questions.map((question) => (
              <QuestionCard
                key={question.id}
                conversationId={conversation.id}
                question={question}
                agentId={conversation.agentId}
                agentDisplay={agentDisplay}
                canAnswer={canStop}
                parked={turn?.parked === true}
                // The poll brings the next state; until then the card is gone.
                onAnswered={(questionId) => setQuestions((list) => list.filter((entry) => entry.id !== questionId))}
              />
            ))}
          {conversation && working && (
            <Typing agentId={conversation.agentId} name={agentDisplay} starting={starting} waiting={waiting} onStop={canStop ? () => void stop() : undefined} stopping={stopping} error={stopError} />
          )}
          {conversation?.status === "failed" && (
            <div className="mx-auto mt-3 flex max-w-[85%] flex-col gap-1 rounded-md bg-danger-soft px-3 py-1.5 text-[12px] text-danger" data-testid="turn-failed">
              <div className="flex items-center gap-2">
                <AlertCircle className="size-3.5 shrink-0" /> {agentDisplay} could not finish the last turn. Send a message to try again.
              </div>
              {turn?.phase === "failed" && turn.error && (
                <pre className="scroll-thin max-h-32 overflow-auto whitespace-pre-wrap break-words pl-5 font-mono text-[11px]">{turn.error}</pre>
              )}
            </div>
          )}
          {conversation && !working && turn?.phase === "stopped" && (
            <div className="mx-auto mt-3 flex items-center gap-2 rounded-md bg-hover px-3 py-1.5 text-[12px] text-fg-2" data-testid="turn-stopped">
              <CircleStop className="size-3.5" /> {turn.stoppedBy ? `${personName({ principal: turn.stoppedBy, name: null })} stopped the turn.` : "The turn was stopped."} Its work can be incomplete.
            </div>
          )}
          {!loaded && <div className="py-10 text-center text-[13px] text-fg-3">Loading messages…</div>}
        </div>
      </div>

      {conversation?.kind === "thread" ? (
        <ThreadComposer key={id} agentId={conversation.agentId} agentDisplay={agentDisplay} onSend={(text) => void send(text)} />
      ) : (
        <Composer key={id} placeholder={conversation ? `Message ${agentDisplay}` : "Type a message"} disabled={!conversation} onSend={(text) => void send(text)} />
      )}

      {showMembers && conversation && (
        <MembersDialog conversation={conversation} canManage={canManage} onClose={() => setShowMembers(false)} onChange={setConversation} />
      )}
    </div>
  );
}

type Row =
  | { kind: "day"; key: string; label: string }
  | { kind: "message"; message: Message; first: boolean }
  | { kind: "activity"; key: string; entries: Activity[]; last: boolean };

function authorKey(m: Message): string {
  return m.author.kind === "agent" ? `agent:${m.author.agentId}` : m.author.principal;
}

/**
 * Day separators, and a header only on the first message of a run by one author (within 5 minutes). The agent's work
 * in a turn comes after the person's message of the turn (`u_<turn>`); work of no known turn comes at the end.
 */
function groupRows(messages: Message[], activity: Activity[]): Row[] {
  const rows: Row[] = [];
  const byTurn = new Map<string, Activity[]>();
  for (const a of activity) {
    const key = a.turn ?? "";
    byTurn.set(key, [...(byTurn.get(key) ?? []), a]);
  }
  const lastTurn = [...messages].reverse().find((m) => m.author.kind === "person" && m.turn)?.turn;
  const shown = new Set<string>();
  let lastDay = "";
  let prev: Message | null = null;
  for (const m of messages) {
    const day = new Date(m.at).toDateString();
    if (day !== lastDay) {
      rows.push({ kind: "day", key: `day-${day}`, label: dayLabel(m.at) });
      lastDay = day;
      prev = null;
    }
    const first = !prev || authorKey(prev) !== authorKey(m) || new Date(m.at).getTime() - new Date(prev.at).getTime() > 5 * 60_000;
    rows.push({ kind: "message", message: m, first });
    prev = m;
    const entries = m.author.kind === "person" && m.turn ? byTurn.get(m.turn) : undefined;
    if (entries && m.turn && !shown.has(m.turn)) {
      shown.add(m.turn);
      rows.push({ kind: "activity", key: `activity-${m.turn}`, entries, last: m.turn === lastTurn });
      prev = null;
    }
  }
  const rest = [...byTurn.entries()].filter(([turn]) => !shown.has(turn)).flatMap(([, entries]) => entries);
  if (rest.length > 0) rows.push({ kind: "activity", key: "activity-rest", entries: rest, last: true });
  return rows;
}

function ConversationIntro({ conversation, agentDisplay }: { conversation: Conversation; agentDisplay: string }) {
  return (
    <div className="flex flex-col items-center gap-2 pb-2 pt-6 text-center">
      <AgentAvatar name={agentDisplay} id={conversation.agentId} size="xl" />
      <div className="text-[15px] font-semibold">{conversation.title}</div>
      <div className="max-w-md text-[12px] text-fg-2">
        {conversation.kind === "chat"
          ? conversation.visibility === "private"
            ? `A private chat with ${agentDisplay}. Only the members, the agent's sponsors and auditors can read it.`
            : `A chat with ${agentDisplay}.`
          : `A thread in ${teamLabel(conversation.team)}. Every person who can invoke ${agentDisplay} can read it and reply.`}
        {" "}Started by {personName(conversation.createdBy)}.
      </div>
    </div>
  );
}

function DaySeparator({ label }: { label: string }) {
  return (
    <div className="my-3 flex items-center gap-3 text-[11px] font-medium text-fg-3">
      <div className="h-px flex-1 bg-line" />
      {label}
      <div className="h-px flex-1 bg-line" />
    </div>
  );
}

function MessageRow({ message, first, mine, working }: { message: Message; first: boolean; mine: boolean; working: boolean }) {
  if (mine) {
    const status = message.status === "failed" ? "failed" : message.status === "stopped" ? "stopped" : message.status === "working" && working ? "working" : undefined;
    return <MyBubble text={message.text} at={message.at} first={first} status={status} />;
  }
  const author = message.author;
  const name = author.kind === "agent" ? author.displayName : personName(author);
  return (
    <div className={cx("group flex gap-2.5", first ? "mt-3" : "mt-0.5")} data-author={author.kind}>
      <div className="w-8 shrink-0 pt-0.5">
        {first && (author.kind === "agent" ? <AgentAvatar name={name} id={author.agentId} /> : <PersonAvatar name={name} id={author.principal} />)}
      </div>
      <div className="min-w-0 max-w-[85%] md:max-w-[75%]">
        <div
          className={cx(
            "rounded-lg bg-theirs px-3.5 py-2 text-[14px] shadow-card",
            author.kind === "agent" && "border-l-[3px] border-accent",
          )}
        >
          {first && (
            <div className="mb-0.5 flex items-baseline gap-2">
              <span className="text-[12px] font-semibold">{name}</span>
              {author.kind === "agent" && <span className="rounded bg-accent-soft px-1 text-[10px] font-semibold uppercase tracking-wide text-accent-text">Agent</span>}
              <span className="text-[11px] text-fg-3">{messageTime(message.at)}</span>
            </div>
          )}
          <Markdown text={message.text} />
        </div>
        {message.status === "failed" && <div className="mt-0.5 text-[11px] text-danger">This turn failed.</div>}
        {message.status === "stopped" && <div className="mt-0.5 text-[11px] text-fg-3">Stopped.</div>}
      </div>
      <CopyButton text={message.text} label="Copy message" className="-ml-1.5 mt-1" />
    </div>
  );
}

function MyBubble({ text, at, first, status, error, onRetry }: { text: string; at: string; first: boolean; status?: "sending" | "working" | "failed" | "stopped"; error?: string; onRetry?: () => void }) {
  return (
    <div className={cx("flex flex-col items-end", first ? "mt-3" : "mt-0.5")} data-author="me">
      {first && <div className="mb-0.5 mr-1 text-[11px] text-fg-3">{messageTime(at)}</div>}
      <div className="group flex w-full items-start justify-end gap-1">
        <CopyButton text={text} label="Copy message" className="mt-1" />
        <div className={cx("min-w-0 max-w-[85%] rounded-lg bg-mine px-3.5 py-2 text-[14px] md:max-w-[70%]", status === "sending" && "opacity-70", status === "failed" && "ring-1 ring-danger")}>
          <Markdown text={text} />
        </div>
      </div>
      {status === "sending" && <div className="mr-1 mt-0.5 text-[11px] text-fg-3">Sending…</div>}
      {status === "stopped" && <div className="mr-1 mt-0.5 text-[11px] text-fg-3">Stopped</div>}
      {status === "working" && (
        <div className="mr-1 mt-0.5 flex items-center gap-1.5 text-[11px] text-fg-3">
          Working <span className="dots text-accent"><i /><i /><i /></span>
        </div>
      )}
      {status === "failed" && (
        <div className="mr-1 mt-0.5 flex items-center gap-2 text-[11px] text-danger">
          <span>{error ? `Not sent: ${error}` : "Failed"}</span>
          {onRetry && (
            <button className="inline-flex items-center gap-1 font-semibold hover:underline" onClick={onRetry}>
              <RotateCw className="size-3" /> Retry
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Typing({ agentId, name, starting, waiting, onStop, stopping, error }: { agentId: string; name: string; starting: boolean; waiting: boolean; onStop?: () => void; stopping: boolean; error: string | null }) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2.5" data-testid="working">
      <AgentAvatar name={name} id={agentId} />
      <div className="flex items-center gap-2 rounded-lg bg-theirs px-3.5 py-2.5 text-[12px] text-fg-2 shadow-card">
        {!waiting && <span className="dots text-accent"><i /><i /><i /></span>}
        {waiting ? `${name} is waiting for your answer.` : starting ? "Starting the sandbox…" : `${name} is working…`}
      </div>
      {onStop && (
        <button
          className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium text-fg-2 ring-1 ring-line hover:bg-hover hover:text-danger disabled:opacity-60"
          onClick={onStop}
          disabled={stopping}
          title="Stop the agent's turn"
          data-testid="stop-turn"
        >
          <CircleStop className="size-3.5" /> {stopping ? "Stopping…" : "Stop"}
        </button>
      )}
      {error && <span className="text-[11px] text-danger">Not stopped: {error}</span>}
    </div>
  );
}


/**
 * The compose box of a thread: the agent answers only a message that mentions it (@ and its name or ID). Typing @
 * offers the thread's agent; Enter or Tab puts "@<name> " in the text.
 */
function ThreadComposer({ agentId, agentDisplay, onSend }: { agentId: string; agentDisplay: string; onSend: (text: string) => void }) {
  const [text, setText] = useState("");
  const [picker, setPicker] = useState<{ start: number } | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);

  const onText = (value: string) => {
    setText(value);
    const caret = ref.current?.selectionStart ?? value.length;
    const m = /(^|\s)@([\w-]*)$/.exec(value.slice(0, caret));
    const query = (m?.[2] ?? "").toLowerCase();
    if (m && (`${agentDisplay} ${agentId}`.toLowerCase().includes(query) || agentDisplay.toLowerCase().replace(/\s+/g, "").startsWith(query))) {
      setPicker({ start: caret - (m[2]?.length ?? 0) - 1 });
    } else setPicker(null);
  };

  const choose = () => {
    if (!picker) return;
    const caret = ref.current?.selectionStart ?? text.length;
    const mention = `@${agentDisplay} `;
    const next = text.slice(0, picker.start) + mention + text.slice(caret).replace(/^\s+/, "");
    setText(next);
    setPicker(null);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(picker.start + mention.length, picker.start + mention.length);
    });
  };

  return (
    <div className="relative">
      {picker && (
        <div className="pop-in absolute bottom-full left-3 z-30 mb-1 w-72 rounded-lg bg-surface p-1 shadow-pop md:left-6" role="listbox" data-testid="mention-picker">
          <div className="px-2.5 pb-1 pt-1.5 text-[11px] font-semibold text-fg-3">Agent of this thread</div>
          <button
            role="option"
            aria-selected
            onMouseDown={(e) => { e.preventDefault(); choose(); }}
            className="flex w-full items-center gap-2.5 rounded-md bg-accent-soft px-2.5 py-1.5 text-left"
          >
            <AgentAvatar name={agentDisplay} id={agentId} size="sm" />
            <span className="block text-[13px] font-semibold">{agentDisplay}</span>
          </button>
        </div>
      )}
      <Composer
        placeholder={`Reply in the thread. Mention @${agentDisplay} to ask it`}
        value={text}
        onChange={onText}
        textareaRef={ref}
        onSend={onSend}
        hint={
          <>
            <AtSign className="mr-0.5 inline size-3 align-[-2px]" />
            {agentDisplay} answers only messages that mention it, and then reads the messages since its last reply.
          </>
        }
        onKeyDownExtra={(e) => {
          if (!picker) return false;
          if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); choose(); return true; }
          if (e.key === "Escape") { setPicker(null); return true; }
          return false;
        }}
      />
    </div>
  );
}
