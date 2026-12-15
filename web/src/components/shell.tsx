import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { Bot, Check, ChevronDown, LogOut, MessageSquare, UsersRound } from "lucide-react";
import { authConfig, currentDevPerson, signOut, switchDevPerson } from "@/lib/auth.ts";
import { rememberPeople, setMePrincipal, useIdentity } from "@/lib/hooks.ts";
import { agentsQuery, directoryQuery, meQuery, peopleQuery } from "@/lib/queries.ts";
import { clearPersistedCache } from "@/lib/query-client.ts";
import { AppContext } from "./app-context.tsx";
import { NewChatDialog } from "./new-chat-dialog.tsx";
import { PersonAvatar, cx } from "./ui.tsx";

const NAV = [
  { to: "/chats", label: "Chat", icon: MessageSquare },
  { to: "/rooms", label: "Rooms", icon: UsersRound },
  { to: "/agents", label: "Agents", icon: Bot },
] as const;

export function Shell() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();
  const agents = useQuery(agentsQuery());
  const directory = useQuery(directoryQuery());
  const me = useQuery(meQuery());
  // The names of the people (the query cache gives them to personName); the list itself is not shown here.
  useQuery(peopleQuery());
  const [newChat, setNewChat] = useState<{ agentId?: string; persona?: string } | null>(null);

  useEffect(() => {
    const devPeople = authConfig().devPeople;
    if (devPeople) rememberPeople(devPeople);
  }, []);
  useEffect(() => {
    if (me.data) setMePrincipal(me.data.principal);
  }, [me.data]);

  const agentName = useCallback(
    (id: string) => agents.data?.find((a) => a.id === id)?.displayName ?? directory.data?.find((a) => a.id === id)?.displayName ?? id,
    [agents.data, directory.data],
  );
  const value = useMemo(
    () => ({ agents: agents.data ?? null, agentName, openNewChat: (agentId?: string, persona?: string) => setNewChat({ agentId, persona }) }),
    [agents.data, agentName],
  );

  return (
    <AppContext.Provider value={value}>
      <div className="flex h-full flex-col">
        <TopBar />
        <div className="flex min-h-0 flex-1 flex-col-reverse md:flex-row">
          <nav className="flex shrink-0 justify-around border-t border-line bg-rail md:w-[68px] md:flex-col md:justify-start md:gap-1 md:border-t-0 md:pt-2" aria-label="Apps">
            {NAV.map(({ to, label, icon: Icon }) => {
              const active = path === to || path.startsWith(`${to}/`);
              return (
                <Link
                  key={to}
                  to={to}
                  className={cx(
                    "group relative flex flex-1 flex-col items-center gap-0.5 py-2 text-[10px] font-medium md:mx-1 md:flex-none md:rounded-md md:py-2.5",
                    active ? "text-accent-text" : "text-fg-2 hover:text-fg md:hover:bg-hover",
                  )}
                >
                  {active && <span className="absolute left-0 top-1/2 hidden h-5 w-[3px] -translate-y-1/2 rounded-r bg-accent md:block" />}
                  <Icon className="size-5" strokeWidth={active ? 2.2 : 1.7} fill={active ? "currentColor" : "none"} fillOpacity={active ? 0.15 : 0} />
                  {label}
                </Link>
              );
            })}
          </nav>
          <main className="flex min-h-0 min-w-0 flex-1">
            <Outlet />
          </main>
        </div>
      </div>
      {newChat && (
        <NewChatDialog
          initialAgentId={newChat.agentId}
          initialPersona={newChat.persona}
          onClose={() => setNewChat(null)}
          onCreated={(id) => {
            setNewChat(null);
            void navigate({ to: "/chats/$id", params: { id } });
          }}
        />
      )}
    </AppContext.Provider>
  );
}

/** The page of a route that takes longer than 300 ms (router.tsx, `defaultPendingMs`). */
export function PendingPage() {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center bg-app" role="status" aria-live="polite" data-testid="route-pending">
      <span className="flex items-center gap-2 text-[13px] text-fg-3">
        <span className="dots text-accent"><i /><i /><i /></span> Loading…
      </span>
    </div>
  );
}

function TopBar() {
  return (
    <header className="flex h-12 shrink-0 items-center gap-3 bg-rail px-3 md:px-4">
      <Link to="/chats" className="flex items-center gap-2">
        <img src="/icon.svg" alt="" className="size-7" />
        <span className="text-[15px] font-semibold tracking-tight">Agent Plane</span>
      </Link>
      <span className="hidden rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-accent-text sm:inline">
        {authConfig().auth === "dev" ? "Dev sign-in" : "Playground"}
      </span>
      <div className="flex-1" />
      <WhoAmI />
    </header>
  );
}

function WhoAmI() {
  const me = useIdentity();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);
  const name = me.name ?? "Signed in";
  const people = authConfig().devPeople ?? [];
  const current = currentDevPerson();

  return (
    <div ref={ref} className="relative">
      <button
        className="flex items-center gap-2 rounded-md py-1 pl-1 pr-2 hover:bg-hover"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="whoami"
      >
        <PersonAvatar name={name} id={me.principal ?? name} size="sm" />
        <span className="hidden text-left leading-tight sm:block">
          <span className="block text-[10px] text-fg-3">Signed in as</span>
          <span className="block text-[13px] font-semibold">{name}</span>
        </span>
        <ChevronDown className="size-3.5 text-fg-3" />
      </button>
      {open && (
        <div role="menu" className="pop-in absolute right-0 top-full z-40 mt-1 w-72 rounded-lg bg-surface p-1.5 shadow-pop">
          {me.mode === "dev" ? (
            <>
              <div className="px-2.5 pb-1.5 pt-1 text-[11px] text-fg-3">
                Dev sign-in. Each browser tab can be a different person.
              </div>
              {people.map((p) => (
                <button
                  key={p.principal}
                  role="menuitemradio"
                  aria-checked={p.principal === current?.principal}
                  className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left hover:bg-hover"
                  onClick={() => {
                    setOpen(false);
                    if (p.principal === current?.principal) return;
                    switchDevPerson(p.principal);
                    // Start again as the new person: no lists or drafts of the other person stay.
                    location.reload();
                  }}
                >
                  <PersonAvatar name={p.name} id={p.principal} size="sm" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-semibold">{p.name}</span>
                    <span className="block truncate text-[11px] text-fg-3">
                      {p.groups.length} group{p.groups.length === 1 ? "" : "s"}{p.roles.length ? ` · ${p.roles.join(", ")}` : ""}
                    </span>
                  </span>
                  {p.principal === current?.principal && <Check className="size-4 text-accent" />}
                </button>
              ))}
            </>
          ) : (
            <button className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-[13px] hover:bg-hover" onClick={() => void signOut(() => clearPersistedCache(queryClient))}>
              <LogOut className="size-4" /> Sign out
            </button>
          )}
        </div>
      )}
    </div>
  );
}
