import { useState } from "react";
import { AlertCircle, Bot, Check, ChevronDown, ChevronRight, CircleSlash, Info, Loader2, Wrench } from "lucide-react";
import { duration } from "@/lib/format.ts";
import type { Activity } from "@/lib/types.ts";
import { cx } from "./ui.tsx";

/** A compact row "Used 3 tools" under a person's message; it opens to the list of the turn's work. */
export function ActivityRow({ entries, live }: { entries: Activity[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const errors = entries.filter((entry) => entry.status === "error").length;
  const running = entries.filter((entry) => entry.status === "running").length;
  const tools = entries.filter((entry) => entry.kind === "tool").length;
  const label = summary(entries, tools);
  return (
    <div className="ml-[42px] mt-1.5 max-w-[85%] md:max-w-[75%]" data-testid="activity">
      <button
        className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[12px] text-fg-2 hover:bg-hover"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        data-testid="activity-toggle"
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        {running > 0 && live ? <Loader2 className="size-3.5 animate-spin text-accent" /> : <Wrench className="size-3.5" />}
        <span>{running > 0 && live ? `${label}, ${running} running` : label}</span>
        {errors > 0 && (
          <span className="inline-flex items-center gap-1 text-danger">
            <AlertCircle className="size-3.5" /> {errors} failed
          </span>
        )}
      </button>
      {open && (
        <ul className="mt-1 flex flex-col gap-1 border-l border-line pl-3" data-testid="activity-list">
          {entries.map((entry) => (
            <ActivityItem key={entry.id} entry={entry} live={live} nested={!!entry.parent && entries.some((e) => e.id === entry.parent)} />
          ))}
        </ul>
      )}
    </div>
  );
}

function summary(entries: Activity[], tools: number): string {
  const parts: string[] = [];
  if (tools > 0) parts.push(`Used ${tools} ${tools === 1 ? "tool" : "tools"}`);
  const subagents = entries.filter((entry) => entry.kind === "subagent").length;
  if (subagents > 0) parts.push(`${subagents} ${subagents === 1 ? "sub-agent" : "sub-agents"}`);
  const jobs = entries.filter((entry) => entry.kind === "job").length;
  if (jobs > 0) parts.push(`${jobs} ${jobs === 1 ? "job" : "jobs"}`);
  const notices = entries.filter((entry) => entry.kind === "notice" || entry.kind === "other").length;
  if (notices > 0) parts.push(`${notices} ${notices === 1 ? "note" : "notes"}`);
  return parts.join(", ") || "Activity";
}

function StatusIcon({ entry, live }: { entry: Activity; live: boolean }) {
  if (entry.kind === "notice") return entry.status === "error" ? <AlertCircle className="size-3.5 text-danger" /> : <Info className="size-3.5 text-fg-3" />;
  switch (entry.status) {
    case "running":
      return live ? <Loader2 className="size-3.5 animate-spin text-accent" /> : <CircleSlash className="size-3.5 text-fg-3" />;
    case "error":
      return <AlertCircle className="size-3.5 text-danger" />;
    case "canceled":
      return <CircleSlash className="size-3.5 text-fg-3" />;
    default:
      return <Check className="size-3.5 text-ok" />;
  }
}

const STATUS_LABEL: Record<Activity["status"], string> = { running: "running", ok: "ok", error: "error", canceled: "canceled" };

function ActivityItem({ entry, live, nested }: { entry: Activity; live: boolean; nested: boolean }) {
  const [open, setOpen] = useState(entry.status === "error" && entry.kind !== "notice");
  const details = !!(entry.input || entry.output || entry.error);
  const isNotice = entry.kind === "notice";
  // A running entry of a turn that ended: it did not end in Sand (the turn stopped or failed).
  const status = entry.status === "running" && !live ? "not finished" : STATUS_LABEL[entry.status];
  return (
    <li className={cx("text-[12px]", nested && "ml-4")} data-testid="activity-item" data-status={entry.status}>
      <button
        className={cx("flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left", details && "hover:bg-hover", !details && "cursor-default")}
        onClick={() => details && setOpen((o) => !o)}
        aria-expanded={details ? open : undefined}
      >
        <StatusIcon entry={entry} live={live} />
        {entry.kind === "subagent" && <Bot className="size-3.5 text-fg-3" />}
        {isNotice ? (
          <span className={cx("min-w-0 flex-1 truncate", entry.status === "error" ? "text-danger" : "text-fg-2")}>{entry.error ?? entry.output}</span>
        ) : (
          <>
            <span className="font-mono text-[12px] text-fg">{entry.name}</span>
            {entry.title && <span className="min-w-0 truncate text-fg-3">{entry.title}</span>}
            {!entry.title && entry.input && !open && <span className="min-w-0 truncate text-fg-3">{firstLine(entry.input)}</span>}
            <span className="ml-auto flex shrink-0 items-center gap-2 pl-2 text-[11px] text-fg-3">
              {entry.durationMs !== null && <span>{duration(entry.durationMs)}</span>}
              <span className={cx(entry.status === "error" && "text-danger")}>{status}</span>
            </span>
          </>
        )}
      </button>
      {open && details && !isNotice && (
        <div className="mb-1 ml-5 mt-0.5 flex flex-col gap-1">
          {entry.input && <Value label="Arguments" text={entry.input} />}
          {entry.output && <Value label="Result" text={entry.output} />}
          {entry.error && <Value label="Error" text={entry.error} danger />}
        </div>
      )}
    </li>
  );
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim() && l.trim() !== "{") ?? text;
  return line.trim();
}

function Value({ label, text, danger }: { label: string; text: string; danger?: boolean }) {
  return (
    <div>
      <div className={cx("text-[10px] font-semibold uppercase tracking-wide", danger ? "text-danger" : "text-fg-3")}>{label}</div>
      <pre className={cx("scroll-thin max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-hover px-2 py-1 font-mono text-[11px]", danger ? "text-danger" : "text-fg-2")}>{text}</pre>
    </div>
  );
}
