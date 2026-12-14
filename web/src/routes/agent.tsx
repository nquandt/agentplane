import { useState, type ReactNode } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { ArrowLeft, ChevronRight, CircleCheck, CircleSlash, FlaskConical, KeyRound, MessageSquarePlus, Server, SearchX, UserRound, UsersRound, Wrench } from "lucide-react";
import { useApp } from "@/components/app-context.tsx";
import { RunBench } from "@/components/run-form.tsx";
import { AgentAvatar, Button, Empty, ErrorNote, PersonAvatar, VisibilityBadge, cx } from "@/components/ui.tsx";
import { ApiError, api } from "@/lib/api.ts";
import { teamLabel } from "@/lib/format.ts";
import { personName, rememberPeople, useLoad } from "@/lib/hooks.ts";
import type { AgentDetail, AgentDetailAnswer, PrincipalList } from "@/lib/types.ts";

/** `/agents/:id`: who the agent is, who may use it, its personas, its tools and where it runs. */
export function AgentPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const page = useLoad(async () => {
    const answer = await api.agent(id);
    rememberPeople([...answer.agent.sponsors, ...answer.agent.maintainers.people, ...answer.agent.invoke.people]);
    return answer;
  }, [id], 60_000);

  if (page.error instanceof ApiError && page.error.status === 404) {
    return (
      <Empty icon={<SearchX className="size-7" />} title="This agent is not available">
        There is no such agent, or you cannot see it. <Link to="/agents" className="text-accent-text hover:underline">All agents</Link>
      </Empty>
    );
  }

  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-app">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-8 md:py-8">
        <Link to="/agents" className="inline-flex items-center gap-1 text-[12px] font-medium text-fg-2 hover:text-fg">
          <ArrowLeft className="size-3.5" /> Agents
        </Link>
        <div className="mt-3"><ErrorNote error={page.data ? null : page.error} /></div>
        {page.data ? <AgentBody answer={page.data} /> : !page.error && <div className="py-10 text-center text-[13px] text-fg-3">Loading…</div>}
      </div>
    </div>
  );
}

function AgentBody({ answer }: { answer: AgentDetailAnswer }) {
  const { agent, access } = answer;
  const { openNewChat } = useApp();
  const [persona, setPersona] = useState("");
  const canInvoke = access.invoke.allow;

  return (
    <div className="space-y-4" data-testid="agent-page">
      <section className="rounded-xl bg-surface p-5 shadow-card">
        <div className="flex flex-wrap items-start gap-4">
          <AgentAvatar name={agent.displayName} id={agent.id} size="xl" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-bold">{agent.displayName}</h1>
              <VisibilityBadge visibility={agent.visibility} />
            </div>
            <div className="text-[12px] text-fg-3">Team {teamLabel(agent.team)} · {agent.id}</div>
            <p className="mt-2 text-[14px] leading-relaxed text-fg-2">{agent.description}</p>
            <p className="mt-1 text-[12px] text-fg-3">
              {agent.visibility === "private"
                ? "A new conversation is private: its members, the sponsors and auditors read it."
                : "A new thread is visible to the team: every person who may invoke the agent reads it."}
            </p>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line pt-4">
          {canInvoke ? (
            <>
              <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-ok"><CircleCheck className="size-4" /> You can invoke this agent</span>
              <div className="ml-auto flex flex-wrap items-center gap-2">
                {agent.personas.length > 0 && (
                  <select aria-label="Persona" className="h-8 rounded-md bg-hover px-2 text-[13px] text-fg ring-1 ring-line focus:outline-none focus:ring-accent" value={persona} onChange={(e) => setPersona(e.target.value)}>
                    <option value="">Default ({agent.personas[0]!.id})</option>
                    {agent.personas.map((p) => <option key={p.id} value={p.id}>{p.id}</option>)}
                  </select>
                )}
                <Button variant="primary" onClick={() => openNewChat(agent.id, persona || undefined)} data-testid="agent-start-chat">
                  <MessageSquarePlus className="size-3.5" /> Start a chat
                </Button>
              </div>
            </>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-fg-2">
              <CircleSlash className="size-4" /> No access{access.invoke.allow ? "" : `: ${access.invoke.message}`}. To get access, ask a sponsor.
            </span>
          )}
        </div>
      </section>

      <div className="grid gap-4 md:grid-cols-2">
        <Card icon={<UserRound className="size-4" />} title="Sponsors">
          <PeopleList people={agent.sponsors} empty="No sponsor." />
          <p className="mt-2 text-[12px] text-fg-3">Accountable for the agent. They approve access and elevations.</p>
        </Card>
        <Card icon={<UsersRound className="size-4" />} title="Maintainers">
          <Principals list={agent.maintainers} empty="Only the sponsors." />
        </Card>
        <Card icon={<KeyRound className="size-4" />} title="Who may invoke" className="md:col-span-2">
          <Principals list={agent.invoke} empty="No one." />
        </Card>
      </div>

      <Card icon={<UserRound className="size-4" />} title={`Personas (${agent.personas.length})`}>
        {agent.personas.length === 0 ? (
          <>
            <p className="text-[13px] text-fg-2">No persona. Each conversation gets the agent's own instructions.</p>
            <Instructions text={agent.instructions} hidden={!access.readInstructions} />
          </>
        ) : (
          <ul className="divide-y divide-line">
            {agent.personas.map((p) => (
              <li key={p.id} className="py-3 first:pt-0 last:pb-0" data-testid="persona">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-hover px-2 py-0.5 font-mono text-[12px] ring-1 ring-line">{p.id}</span>
                  {p.default && <span className="rounded bg-accent-soft px-1.5 text-[10px] font-semibold uppercase tracking-wide text-accent-text">Default</span>}
                  {canInvoke && (
                    <Button variant="ghost" className="ml-auto h-7" onClick={() => openNewChat(agent.id, p.id)}>
                      <MessageSquarePlus className="size-3.5" /> Chat as {p.id}
                    </Button>
                  )}
                </div>
                <p className="mt-1 text-[13px] text-fg-2">{p.description}</p>
                <Instructions text={p.instructions} hidden={!access.readInstructions} />
              </li>
            ))}
          </ul>
        )}
      </Card>

      {(agent.runPersonas?.length ?? 0) > 0 && (
        <Card icon={<FlaskConical className="size-4" />} title={`Test a run (${agent.runPersonas!.length} run persona${agent.runPersonas!.length === 1 ? "" : "s"})`}>
          {canInvoke ? (
            <RunBench agentId={agent.id} personas={agent.runPersonas!} />
          ) : (
            <p className="text-[13px] text-fg-3">Only a person who may invoke the agent can start a run. To get access, ask a sponsor.</p>
          )}
        </Card>
      )}

      <Card icon={<Wrench className="size-4" />} title={`Tools (${agent.grants.length} grant${agent.grants.length === 1 ? "" : "s"})`}>
        <Grants agent={agent} />
      </Card>

      <Card icon={<Server className="size-4" />} title="Environments and pools">
        <ul className="space-y-2">
          {agent.environments.map((env) => (
            <li key={env.name} className="text-[13px]">
              <span className="font-semibold">{env.name}</span>
              {env.current && <span className="ml-2 rounded bg-accent-soft px-1.5 text-[10px] font-semibold uppercase tracking-wide text-accent-text">This deployment</span>}
              <ul className="mt-1 space-y-0.5 pl-3">
                {env.pools.map((pool) => (
                  <li key={pool.id} className="text-fg-2">
                    <span className="font-mono text-[12px]">{pool.id}</span>
                    {pool.description && <span className="text-fg-3"> · {pool.description}</span>}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

function Card({ icon, title, children, className }: { icon: ReactNode; title: string; children: ReactNode; className?: string }) {
  return (
    <section className={cx("rounded-xl bg-surface p-4 shadow-card", className)}>
      <h2 className="mb-3 flex items-center gap-2 text-[13px] font-semibold text-fg-2">
        <span className="text-accent">{icon}</span> {title}
      </h2>
      {children}
    </section>
  );
}

function PeopleList({ people, empty }: { people: { principal: string; name: string | null }[]; empty: string }) {
  if (people.length === 0) return <p className="text-[13px] text-fg-3">{empty}</p>;
  return (
    <ul className="flex flex-wrap gap-1.5">
      {people.map((p) => (
        <li key={p.principal} title={p.principal} className="inline-flex items-center gap-1.5 rounded-full bg-hover py-0.5 pl-0.5 pr-2 text-[12px] ring-1 ring-line">
          <PersonAvatar name={personName(p)} id={p.principal} size="xs" />
          {personName(p)}
        </li>
      ))}
    </ul>
  );
}

function Principals({ list, empty }: { list: PrincipalList; empty: string }) {
  if (list.people.length === 0 && list.groups.length === 0) return <p className="text-[13px] text-fg-3">{empty}</p>;
  return (
    <div className="space-y-2">
      {list.people.length > 0 && <PeopleList people={list.people} empty="" />}
      {list.groups.length > 0 && (
        <ul className="space-y-1">
          {list.groups.map((g) => (
            <li key={g.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]">
              <UsersRound className="size-3.5 text-fg-3" />
              <span className="font-mono text-[11px] text-fg-2">{g.id}</span>
              {g.member && <span className="rounded bg-accent-soft px-1.5 text-[10px] font-semibold uppercase tracking-wide text-accent-text">You are a member</span>}
            </li>
          ))}
        </ul>
      )}
      {list.groups.length > 0 && <p className="text-[11px] text-fg-3">Entra groups, by object ID.</p>}
    </div>
  );
}

function Instructions({ text, hidden }: { text: string | null; hidden: boolean }) {
  const [open, setOpen] = useState(false);
  if (hidden) return <p className="mt-1.5 text-[12px] text-fg-3">The instructions are visible to the people who may invoke or maintain the agent.</p>;
  if (!text) return null;
  return (
    <div className="mt-1.5">
      <button className="inline-flex items-center gap-1 text-[12px] font-semibold text-accent-text hover:underline" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <ChevronRight className={cx("size-3.5 transition-transform", open && "rotate-90")} /> {open ? "Hide" : "Show"} the session instructions
      </button>
      {open && <pre className="scroll-thin mt-1.5 max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-code p-3 font-mono text-[12px] leading-relaxed ring-1 ring-line">{text}</pre>}
    </div>
  );
}

const TIER: Record<string, string> = { read: "text-fg-2", write: "text-warn", destructive: "text-danger" };

function Grants({ agent }: { agent: AgentDetail }) {
  if (agent.grants.length === 0) return <p className="text-[13px] text-fg-3">No grant: the agent's sessions get no gateway tools.</p>;
  const gateways = Object.values(agent.mcp?.servers ?? {}).map((s) => s.gateway);
  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-[13px]">
          <thead className="text-[11px] uppercase tracking-wide text-fg-3">
            <tr><th className="pb-1.5 pr-3 font-semibold">Upstream</th><th className="pb-1.5 pr-3 font-semibold">Max tier</th><th className="pb-1.5 pr-3 font-semibold">Tools</th><th className="pb-1.5 font-semibold">Note</th></tr>
          </thead>
          <tbody className="divide-y divide-line">
            {agent.grants.map((g) => (
              <tr key={g.upstream} data-testid="grant">
                <td className="py-1.5 pr-3 font-semibold">{g.upstream}</td>
                <td className={cx("py-1.5 pr-3 font-medium", TIER[g.maxTier])}>{g.maxTier}</td>
                <td className="py-1.5 pr-3 font-mono text-[12px]">{g.tools}</td>
                <td className="py-1.5 text-fg-2">{g.note ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {gateways.length > 0 && <p className="mt-2 text-[12px] text-fg-3">A session gets these tools from the gateway {gateways.join(", ")}.</p>}
    </>
  );
}
