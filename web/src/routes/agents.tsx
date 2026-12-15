import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Bot, ChevronRight, CircleCheck, CircleSlash, MessageSquarePlus } from "lucide-react";
import { useApp } from "@/components/app-context.tsx";
import { AgentAvatar, Button, ErrorNote, VisibilityBadge } from "@/components/ui.tsx";
import { teamLabel } from "@/lib/format.ts";
import { accessQuery, directoryQuery } from "@/lib/queries.ts";
import type { AgentSummary, DirectoryEntry } from "@/lib/types.ts";

/** Every agent, with "can invoke" or "no access" and the reason (`GET /v1/agents/{id}/access`). */
export function DirectoryPage() {
  const directory = useQuery(directoryQuery());
  const { agents } = useApp();
  const list = directory.data ?? [];
  // The reason of each "No access": one access query for each agent that this person cannot invoke.
  const denied = list.filter((entry) => !entry.canInvoke);
  const reasons = useQueries({
    queries: denied.map((entry) => accessQuery(entry.id)),
    combine: (results) => {
      const out: Record<string, string> = {};
      results.forEach((result, i) => {
        const id = denied[i]!.id;
        if (result.data) out[id] = result.data.invoke.allow ? "" : result.data.invoke.message;
        else if (result.isError) out[id] = "You are not in the invoke list of this agent.";
      });
      return out;
    },
  });

  const yes = list.filter((a) => a.canInvoke).length;

  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-app">
      <div className="mx-auto max-w-5xl px-4 py-6 md:px-8 md:py-8">
        <div className="flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-lg bg-accent-soft text-accent"><Bot className="size-5" /></div>
          <div>
            <h1 className="text-xl font-bold">Agents</h1>
            <p className="text-[13px] text-fg-2">
              {directory.data ? `${list.length} agents. You can invoke ${yes}.` : "Loading…"} To get access, ask a sponsor of the agent.
            </p>
          </div>
        </div>
        <div className="mt-4"><ErrorNote error={directory.error} /></div>
        <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="directory">
          {list.map((entry) => (
            <AgentCard key={entry.id} entry={entry} summary={agents?.find((a) => a.id === entry.id)} reason={reasons[entry.id]} />
          ))}
        </div>
      </div>
    </div>
  );
}

function AgentCard({ entry, summary, reason }: { entry: DirectoryEntry; summary?: AgentSummary; reason?: string }) {
  const { openNewChat } = useApp();
  return (
    <div className="flex flex-col rounded-xl bg-surface p-4 shadow-card">
      <Link to="/agents/$id" params={{ id: entry.id }} className="group flex items-start gap-3" data-testid="agent-link">
        <AgentAvatar name={entry.displayName} id={entry.id} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-[15px] font-semibold group-hover:text-accent-text group-hover:underline">{entry.displayName}</h2>
            {summary?.visibility && <VisibilityBadge visibility={summary.visibility} />}
          </div>
          <div className="text-[12px] text-fg-3">Team {teamLabel(entry.team)} · {entry.id}</div>
        </div>
        <ChevronRight className="mt-1 size-4 text-fg-3 group-hover:text-fg" />
      </Link>
      <p className="mt-3 flex-1 text-[13px] leading-relaxed text-fg-2">{entry.description}</p>
      {summary?.personas && summary.personas.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {summary.personas.map((p) => (
            <span key={p.id} title={p.description} className="rounded-full bg-hover px-2 py-0.5 text-[11px] text-fg-2 ring-1 ring-line">{p.kind === "run" ? `run: ${p.id}` : p.id}</span>
          ))}
        </div>
      )}
      <div className="mt-4 flex items-center gap-2 border-t border-line pt-3">
        {entry.canInvoke ? (
          <>
            <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-ok" data-testid="can-invoke">
              <CircleCheck className="size-4" /> Can invoke
            </span>
            <Button variant="secondary" className="ml-auto h-7" onClick={() => openNewChat(entry.id)}>
              <MessageSquarePlus className="size-3.5" /> Chat
            </Button>
          </>
        ) : (
          <div className="min-w-0">
            <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-fg-2" data-testid="no-access">
              <CircleSlash className="size-4" /> No access
            </span>
            <div className="mt-0.5 text-[12px] text-fg-3">{reason ?? "Checking…"}</div>
          </div>
        )}
      </div>
    </div>
  );
}
