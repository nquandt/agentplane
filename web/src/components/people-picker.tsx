import { useEffect, useState } from "react";
import { Plus, Search } from "lucide-react";
import { api } from "@/lib/api.ts";
import { personName, rememberPeople } from "@/lib/hooks.ts";
import type { Person, Principal } from "@/lib/types.ts";
import { PersonAvatar, cx, inputClass } from "./ui.tsx";

/** Searches `GET /v1/people` and lists the people who are not in `exclude`. */
export function PeopleSearch({ exclude, onPick, busy }: { exclude: Principal[]; onPick: (person: Person) => void; busy?: Principal | null }) {
  const [q, setQ] = useState("");
  const [people, setPeople] = useState<Person[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      api.people(q.trim()).then(
        (list) => { if (live) { rememberPeople(list); setPeople(list); setError(null); } },
        (err: Error) => { if (live) setError(err.message); },
      );
    }, 150);
    return () => { live = false; clearTimeout(timer); };
  }, [q]);
  const shown = (people ?? []).filter((p) => !exclude.includes(p.principal));
  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-fg-3" />
        <input className={cx(inputClass, "pl-8")} placeholder="Search people" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {error && <div className="text-[12px] text-danger">{error}</div>}
      <div className="max-h-52 space-y-0.5 overflow-y-auto scroll-thin">
        {people === null && <div className="px-2 py-3 text-[13px] text-fg-3">Loading…</div>}
        {people !== null && shown.length === 0 && (
          <div className="px-2 py-3 text-[13px] text-fg-3">{q ? "No match." : "No other people signed in to Agent Plane yet."}</div>
        )}
        {shown.map((p) => (
          <button
            key={p.principal}
            type="button"
            disabled={busy === p.principal}
            onClick={() => onPick(p)}
            className="group flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-hover disabled:opacity-50"
          >
            <PersonAvatar name={personName(p)} id={p.principal} size="sm" />
            <span className="min-w-0 flex-1 truncate text-[13px]">{personName(p)}</span>
            <Plus className="size-4 text-fg-3 group-hover:text-accent" />
          </button>
        ))}
      </div>
    </div>
  );
}
