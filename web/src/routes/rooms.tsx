import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, Outlet, useNavigate, useParams } from "@tanstack/react-router";
import { AtSign, ChevronDown, ChevronRight, Hash, MessageCircleReply, SearchX, UsersRound, X } from "lucide-react";
import { useApp } from "@/components/app-context.tsx";
import { Composer } from "@/components/composer.tsx";
import { ConversationView } from "@/components/conversation.tsx";
import { AgentAvatar, Empty, ErrorNote, PersonAvatar, cx } from "@/components/ui.tsx";
import { ApiError, api, newRequestId } from "@/lib/api.ts";
import { colorFor, initials, messageTime, shortTime, teamLabel } from "@/lib/format.ts";
import { personName, refreshLists, rememberPeople, useLoad } from "@/lib/hooks.ts";
import type { AgentSummary, Conversation, Room } from "@/lib/types.ts";

export function RoomsLayout() {
  const params = useParams({ strict: false }) as { team?: string; id?: string };
  const inside = Boolean(params.team);
  return (
    <>
      <div className={cx("min-h-0 w-full shrink-0 border-r border-line bg-pane md:flex md:w-[320px] lg:w-[340px]", inside ? "hidden" : "flex")}>
        <RoomList team={params.team} thread={params.id} />
      </div>
      <div className={cx("min-h-0 min-w-0 flex-1", inside ? "flex" : "hidden md:flex")}>
        <Outlet />
      </div>
    </>
  );
}

function TeamAvatar({ team, size = "md" }: { team: string; size?: "sm" | "md" | "lg" }) {
  return (
    <span
      className={cx(
        "inline-flex shrink-0 items-center justify-center rounded-md font-semibold text-white",
        size === "sm" ? "size-6 text-[10px]" : size === "md" ? "size-8 text-xs" : "size-10 text-sm",
      )}
      style={{ background: colorFor(`team:${team}`) }}
    >
      {initials(teamLabel(team))}
    </span>
  );
}

function RoomList({ team, thread }: { team?: string; thread?: string }) {
  const rooms = useLoad(() => api.rooms(), [], 30_000);
  return (
    <div className="flex min-h-0 w-full flex-col">
      <div className="flex h-14 shrink-0 items-center px-4">
        <h2 className="text-lg font-bold">Rooms</h2>
      </div>
      <div className="px-4 pb-1 text-[11px] font-semibold uppercase tracking-wide text-fg-3">Your teams</div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-testid="room-list">
        <div className="px-2"><ErrorNote error={rooms.error} /></div>
        {rooms.data === null && !rooms.error && [0, 1].map((i) => <div key={i} className="m-2 h-10 animate-pulse rounded-md bg-hover" />)}
        {rooms.data?.length === 0 && <div className="px-4 py-8 text-center text-[13px] text-fg-2">No rooms: you cannot invoke an agent of a team yet.</div>}
        {rooms.data?.map((room) => <RoomItem key={room.team} room={room} selectedTeam={team} selectedThread={thread} />)}
      </div>
    </div>
  );
}

function RoomItem({ room, selectedTeam, selectedThread }: { room: Room; selectedTeam?: string; selectedThread?: string }) {
  const [open, setOpen] = useState(true);
  const threads = useLoad(() => api.threads(room.team), [room.team], 10_000);
  const channelActive = selectedTeam === room.team && !selectedThread;
  return (
    <div className="mb-1">
      <div className="flex items-center gap-1 rounded-md px-1 py-1.5 hover:bg-hover">
        <button className="inline-flex size-6 items-center justify-center text-fg-3" onClick={() => setOpen(!open)} aria-label={open ? "Collapse" : "Expand"}>
          {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        </button>
        <TeamAvatar team={room.team} />
        <Link to="/rooms/$team" params={{ team: room.team }} className="min-w-0 flex-1 pl-1.5">
          <div className="truncate text-[14px] font-semibold">{teamLabel(room.team)}</div>
          <div className="truncate text-[11px] text-fg-3">{room.agents.map((a) => a.displayName).join(", ")}</div>
        </Link>
        <span className="flex -space-x-1 pr-1">
          {room.agents.slice(0, 3).map((a) => <AgentAvatar key={a.id} name={a.displayName} id={a.id} size="xs" />)}
        </span>
      </div>
      {open && (
        <div className="ml-7 space-y-px border-l border-line pl-2">
          <Link
            to="/rooms/$team"
            params={{ team: room.team }}
            className={cx("flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px]", channelActive ? "bg-selected font-semibold shadow-card" : "text-fg-2 hover:bg-hover")}
          >
            <Hash className="size-3.5" /> General
          </Link>
          {(threads.data ?? []).slice(0, 6).map((t) => (
            <Link
              key={t.id}
              to="/rooms/$team/$id"
              params={{ team: room.team, id: t.id }}
              className={cx(
                "flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px]",
                t.id === selectedThread ? "bg-selected font-semibold shadow-card" : "text-fg-2 hover:bg-hover",
              )}
            >
              <MessageCircleReply className="size-3.5 shrink-0 text-fg-3" />
              <span className="min-w-0 flex-1 truncate">{t.title}</span>
              {t.status === "working" ? <span className="dots text-accent"><i /><i /><i /></span> : <span className="text-[11px] text-fg-3">{shortTime(t.lastActivityAt)}</span>}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

export function RoomsIndex() {
  return (
    <Empty icon={<UsersRound className="size-7" />} title="Rooms">
      A room is the team of an agent. Its threads are visible to every person who can invoke the agent. Pick a room on the left.
    </Empty>
  );
}

/** The General channel of a room: its threads as posts, and a new thread with an @mention of an agent. */
export function ChannelPage() {
  const { team } = useParams({ from: "/rooms/$team/" });
  const navigate = useNavigate();
  const rooms = useLoad(() => api.rooms(), [], 60_000);
  const room = rooms.data?.find((r) => r.team === team);
  const threads = useLoad(async () => {
    const list = await api.threads(team);
    for (const t of list) rememberPeople([t.createdBy, ...t.actors]);
    return list;
  }, [team], 5000);
  const posts = useMemo(() => [...(threads.data ?? [])].reverse(), [threads.data]);
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [posts.length]);

  // No such room (a wrong link, or a room with no agent that the person can invoke): no channel and no composer.
  if ((threads.error instanceof ApiError && threads.error.status === 404) || (rooms.data && !room)) {
    return (
      <Empty icon={<SearchX className="size-7" />} title="This room is not available">
        There is no such room, or you cannot invoke any agent of it. A room is the team of an agent.{" "}
        <Link to="/rooms" className="text-accent-text hover:underline">All rooms</Link>
      </Empty>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-app">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line bg-pane px-3 md:px-5">
        <Link to="/rooms" className="-ml-1 inline-flex size-8 items-center justify-center rounded-md text-fg-2 hover:bg-hover md:hidden" aria-label="Back to rooms">
          <ChevronRight className="size-4 rotate-180" />
        </Link>
        <TeamAvatar team={team} />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-[15px] font-semibold">General</h1>
          <div className="truncate text-[12px] text-fg-2">{teamLabel(team)}</div>
        </div>
        <div className="hidden items-center gap-1.5 sm:flex">
          {room?.agents.map((a) => (
            <span key={a.id} className="inline-flex items-center gap-1.5 rounded-full bg-surface py-0.5 pl-0.5 pr-2.5 text-[12px] font-medium ring-1 ring-line">
              <AgentAvatar name={a.displayName} id={a.id} size="xs" /> {a.displayName}
            </span>
          ))}
        </div>
      </header>
      <div ref={scroller} className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-4xl flex-col gap-3 px-3 py-4 md:px-6">
          <ErrorNote error={threads.error} />
          {threads.data?.length === 0 && (
            <div className="py-16 text-center text-[13px] text-fg-2">No threads yet. Start one below: @mention an agent of the room.</div>
          )}
          {posts.map((t) => <ThreadCard key={t.id} thread={t} />)}
        </div>
      </div>
      <NewThread
        agents={room?.agents ?? []}
        onCreated={(id) => {
          refreshLists();
          void navigate({ to: "/rooms/$team/$id", params: { team, id } });
        }}
        team={team}
      />
    </div>
  );
}

function ThreadCard({ thread }: { thread: Conversation }) {
  const { agentName } = useApp();
  const starter = thread.createdBy;
  // The first message and the number of replies, as a channel post shows them. Loaded again on new activity.
  const page = useLoad(() => api.messages(thread.id, 0, 0), [thread.id, thread.lastActivityAt], 0);
  const first = page.data?.messages[0];
  const replies = Math.max(0, (page.data?.messages.length ?? 1) - 1);
  return (
    <Link
      to="/rooms/$team/$id"
      params={{ team: thread.team, id: thread.id }}
      className="group block rounded-lg bg-surface p-4 shadow-card transition-shadow hover:shadow-pop"
      data-testid="thread-card"
    >
      <div className="flex items-start gap-3">
        <PersonAvatar name={personName(starter)} id={starter.principal} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2 text-[12px]">
            <span className="font-semibold">{personName(starter)}</span>
            <span className="text-fg-3">{messageTime(thread.createdAt)}</span>
          </div>
          <div className="mt-0.5 text-[15px] font-semibold group-hover:text-accent-text">{thread.title}</div>
          {first && <p className="mt-1 line-clamp-2 text-[13px] text-fg-2">{first.text}</p>}
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-fg-2">
            <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft py-0.5 pl-0.5 pr-2 font-medium text-accent-text">
              <AgentAvatar name={agentName(thread.agentId)} id={thread.agentId} size="xs" />@{agentName(thread.agentId)}
            </span>
            {thread.persona && <span className="text-fg-3">{thread.persona}</span>}
          </div>
        </div>
      </div>
      <div className="mt-3 flex items-center gap-2 border-t border-line pt-2.5 text-[12px] text-fg-2">
        <span className="flex -space-x-1.5">
          {thread.actors.slice(0, 4).map((a) => <PersonAvatar key={a.principal} name={personName(a)} id={a.principal} size="xs" ring />)}
        </span>
        {thread.status === "working" ? (
          <span className="flex items-center gap-1.5 text-accent-text"><span className="dots"><i /><i /><i /></span> {agentName(thread.agentId)} is working</span>
        ) : (
          <span>
            {page.data ? `${replies} ${replies === 1 ? "reply" : "replies"} · ` : ""}last activity {shortTime(thread.lastActivityAt)}
          </span>
        )}
        <span className="ml-auto inline-flex items-center gap-1 font-semibold text-accent-text opacity-0 transition-opacity group-hover:opacity-100">
          <MessageCircleReply className="size-3.5" /> Open thread
        </span>
      </div>
    </Link>
  );
}

function NewThread({ team, agents, onCreated }: { team: string; agents: AgentSummary[]; onCreated: (id: string) => void }) {
  const [agent, setAgent] = useState<AgentSummary | null>(null);
  const [text, setText] = useState("");
  const [subject, setSubject] = useState("");
  const [picker, setPicker] = useState<{ query: string; start: number } | null>(null);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const [requestId, setRequestId] = useState(newRequestId);

  // A room with one agent: that agent is the default mention.
  useEffect(() => {
    if (!agent && agents.length === 1) setAgent(agents[0]!);
  }, [agents, agent]);

  const matches = picker ? agents.filter((a) => `${a.displayName} ${a.id}`.toLowerCase().includes(picker.query.toLowerCase())) : [];

  const onText = (value: string) => {
    setText(value);
    const caret = ref.current?.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const m = /(^|\s)@(\w*)$/.exec(before);
    if (m) {
      setPicker({ query: m[2] ?? "", start: caret - (m[2]?.length ?? 0) - 1 });
      setIndex(0);
    } else setPicker(null);
  };

  const choose = (a: AgentSummary) => {
    setAgent(a);
    if (picker) {
      const caret = ref.current?.selectionStart ?? text.length;
      setText((text.slice(0, picker.start) + text.slice(caret)).replace(/^\s+/, ""));
    }
    setPicker(null);
    ref.current?.focus();
  };

  const send = async (content: string) => {
    if (!agent) {
      setError("@mention an agent of the room first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { conversation } = await api.createThread(team, {
        agentId: agent.id,
        content,
        clientRequestId: requestId,
        ...(subject.trim() ? { title: subject.trim() } : {}),
      });
      setSubject("");
      setRequestId(newRequestId());
      onCreated(conversation.id);
    } catch (err) {
      setText(content);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative">
      {picker && matches.length > 0 && (
        <div className="pop-in absolute bottom-full left-3 z-30 mb-1 w-72 rounded-lg bg-surface p-1 shadow-pop md:left-6" role="listbox" data-testid="mention-picker">
          <div className="px-2.5 pb-1 pt-1.5 text-[11px] font-semibold text-fg-3">Agents in {teamLabel(team)}</div>
          {matches.map((a, i) => (
            <button
              key={a.id}
              role="option"
              aria-selected={i === index}
              onMouseDown={(e) => { e.preventDefault(); choose(a); }}
              className={cx("flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left", i === index ? "bg-accent-soft" : "hover:bg-hover")}
            >
              <AgentAvatar name={a.displayName} id={a.id} size="sm" />
              <span className="min-w-0">
                <span className="block text-[13px] font-semibold">{a.displayName}</span>
                <span className="block truncate text-[11px] text-fg-2">{a.description}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      {error && <div className="mx-auto max-w-4xl px-3 md:px-6"><ErrorNote error={error} /></div>}
      <Composer
        placeholder={agent ? `Start a new thread with @${agent.displayName}` : "Type @ to mention an agent, then your message"}
        disabled={busy}
        value={text}
        onChange={onText}
        textareaRef={ref}
        canSend={Boolean(agent)}
        onSend={(content) => void send(content)}
        onKeyDownExtra={(e) => {
          if (!picker || matches.length === 0) return false;
          if (e.key === "ArrowDown") { e.preventDefault(); setIndex((index + 1) % matches.length); return true; }
          if (e.key === "ArrowUp") { e.preventDefault(); setIndex((index - 1 + matches.length) % matches.length); return true; }
          if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); choose(matches[index]!); return true; }
          if (e.key === "Escape") { setPicker(null); return true; }
          return false;
        }}
        before={
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
            {agent ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft py-0.5 pl-0.5 pr-1.5 text-[12px] font-semibold text-accent-text" data-testid="mention-chip">
                <AgentAvatar name={agent.displayName} id={agent.id} size="xs" />@{agent.displayName}
                <button aria-label="Remove the mention" onClick={() => setAgent(null)}><X className="size-3" /></button>
              </span>
            ) : (
              <button
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium text-fg-2 ring-1 ring-line hover:bg-hover"
                onClick={() => { setText(`@${text}`); setPicker({ query: "", start: 0 }); ref.current?.focus(); }}
              >
                <AtSign className="size-3" /> Mention an agent
              </button>
            )}
            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Add a subject"
              className="min-w-0 flex-1 bg-transparent text-[14px] font-semibold placeholder:font-normal placeholder:text-fg-3 focus:outline-none"
            />
          </div>
        }
      />
    </div>
  );
}

export function ThreadPage() {
  const { team, id } = useParams({ from: "/rooms/$team/$id" });
  return <ConversationView id={id} back={{ to: "/rooms/$team", params: { team }, label: "Back to the channel" }} />;
}
