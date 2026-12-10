import { useMemo, useState } from "react";
import { Link, Outlet, useParams } from "@tanstack/react-router";
import { MessageSquare, Search, SquarePen } from "lucide-react";
import { useApp } from "@/components/app-context.tsx";
import { ConversationView } from "@/components/conversation.tsx";
import { AgentAvatar, Button, Empty, ErrorNote, IconButton, cx } from "@/components/ui.tsx";
import { api } from "@/lib/api.ts";
import { shortTime } from "@/lib/format.ts";
import { personName, rememberPeople, useIdentity, useLoad } from "@/lib/hooks.ts";
import type { Conversation } from "@/lib/types.ts";

export function ChatsLayout() {
  const params = useParams({ strict: false }) as { id?: string };
  return (
    <>
      <div className={cx("min-h-0 w-full shrink-0 border-r border-line bg-pane md:flex md:w-[320px] lg:w-[340px]", params.id ? "hidden" : "flex")}>
        <ChatList selected={params.id} />
      </div>
      <div className={cx("min-h-0 min-w-0 flex-1", params.id ? "flex" : "hidden md:flex")}>
        <Outlet />
      </div>
    </>
  );
}

/** The other people of a chat, for its subtitle: "Ben, Chloe". */
function otherPeople(c: Conversation, me: string | null): string {
  const others = c.members.filter((m) => m.principal !== me);
  if (others.length === 0) return "Just you";
  return others.map((m) => personName(m).split(" ")[0]).join(", ");
}

function ChatList({ selected }: { selected?: string }) {
  const { agentName, openNewChat } = useApp();
  const me = useIdentity();
  const chats = useLoad(async () => {
    const list = await api.chats();
    for (const c of list) rememberPeople(c.members);
    return list;
  }, [], 5000);
  const [q, setQ] = useState("");
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return chats.data ?? [];
    return (chats.data ?? []).filter((c) =>
      [c.title, agentName(c.agentId), ...c.members.map((m) => personName(m))].some((s) => s.toLowerCase().includes(needle)),
    );
  }, [chats.data, q, agentName]);

  return (
    <div className="flex min-h-0 w-full flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between px-4">
        <h2 className="text-lg font-bold">Chat</h2>
        <IconButton label="New chat" onClick={() => openNewChat()} data-testid="new-chat">
          <SquarePen className="size-[18px]" />
        </IconButton>
      </div>
      <div className="px-3 pb-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search chats"
            className="h-8 w-full rounded-md bg-hover pl-8 pr-3 text-[13px] ring-1 ring-line placeholder:text-fg-3 focus:outline-none focus:ring-accent"
          />
        </div>
      </div>
      <div className="px-4 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-wide text-fg-3">Recent</div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-testid="chat-list">
        <div className="px-2"><ErrorNote error={chats.error} /></div>
        {chats.data === null && !chats.error && [0, 1, 2].map((i) => <div key={i} className="m-2 h-12 animate-pulse rounded-md bg-hover" />)}
        {chats.data?.length === 0 && (
          <div className="flex flex-col items-center gap-3 px-6 py-10 text-center text-[13px] text-fg-2">
            No chats yet.
            <Button variant="primary" onClick={() => openNewChat()}>Start a chat</Button>
          </div>
        )}
        {shown.map((c) => {
          const active = c.id === selected;
          return (
            <Link
              key={c.id}
              to="/chats/$id"
              params={{ id: c.id }}
              className={cx(
                "flex items-center gap-3 rounded-md px-2.5 py-2 transition-colors",
                active ? "bg-selected shadow-card" : "hover:bg-hover",
              )}
            >
              <AgentAvatar name={agentName(c.agentId)} id={c.agentId} size="lg" />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className={cx("min-w-0 flex-1 truncate text-[14px]", active ? "font-semibold" : "font-medium")}>{c.title}</span>
                  <span className="shrink-0 text-[11px] text-fg-3">{shortTime(c.lastActivityAt)}</span>
                </div>
                <div className="flex items-center gap-1.5 text-[12px] text-fg-2">
                  {c.status === "working" ? (
                    <span className="flex items-center gap-1.5 text-accent-text">
                      <span className="dots"><i /><i /><i /></span> {agentName(c.agentId)} is working
                    </span>
                  ) : (
                    <span className="truncate">
                      {agentName(c.agentId)} · {otherPeople(c, me.principal)}
                    </span>
                  )}
                  {c.status === "failed" && <span className="ml-auto size-2 shrink-0 rounded-full bg-danger" title="The last turn failed" />}
                </div>
              </div>
            </Link>
          );
        })}
      </div>
    </div>
  );
}

export function ChatsIndex() {
  const { openNewChat } = useApp();
  return (
    <Empty icon={<MessageSquare className="size-7" />} title="Chat with your agents">
      <p>Pick a chat on the left, or start a new chat with an agent. Add people to make it a group chat.</p>
      <Button variant="primary" className="mt-4" onClick={() => openNewChat()}>
        <SquarePen className="size-3.5" /> New chat
      </Button>
    </Empty>
  );
}

export function ChatPage() {
  const { id } = useParams({ from: "/chats/$id" });
  return <ConversationView id={id} back={{ to: "/chats", label: "Back to chats" }} />;
}
