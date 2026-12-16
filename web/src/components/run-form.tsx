// The test form of a run persona on an agent's page (docs/runs.md, "The test form"): a form from the input schema (or
// a JSON editor), a run through `POST /v1/runs` as the signed-in person, and the run's state, output, error and Sand session.
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Ban, Braces, CircleCheck, CircleX, ExternalLink, ListChecks, LoaderCircle, Play } from "lucide-react";
import { Button, ErrorNote, cx, inputClass } from "@/components/ui.tsx";
import { RunProblem, api, newRequestId } from "@/lib/api.ts";
import { duration } from "@/lib/format.ts";
import { useIdentity, whenVisible } from "@/lib/hooks.ts";
import { runPersonaQuery, runQuery, useAnswerRunQuestion, useCancelRun, useStartRun } from "@/lib/queries.ts";
import { QuestionCard } from "@/components/question-card.tsx";
import { keys } from "@/lib/query-keys.ts";
import {
  formInput,
  formPlan,
  initialValues,
  inputProblems,
  isTerminal,
  jsonInput,
  outputCheck,
  problemText,
  runErrorNext,
  runRequest,
  STATUS_TEXT,
  type FormField,
  type FormValues,
} from "@/lib/run-form.ts";
import type { RunPersonaDetail, RunProblemBody, RunView } from "@/lib/types.ts";

/** The run personas of an agent, each with its test form. */
export function RunBench({ agentId, personas }: { agentId: string; personas: { id: string; description: string; default: boolean }[] }) {
  const [selected, setSelected] = useState(personas[0]?.id ?? "");
  const detail = useQuery({ ...runPersonaQuery(agentId, selected), enabled: selected !== "" });
  return (
    <div className="space-y-3" data-testid="run-bench">
      <p className="text-[13px] text-fg-2">
        Start a run of a persona with test input. The run uses the run API, as a service does, with you as the caller. It
        is a real run: the agent works in a Sand session and can push branches that its persona allows.
      </p>
      {personas.length > 1 && (
        <div role="tablist" aria-label="Run persona" className="flex flex-wrap gap-1.5">
          {personas.map((p) => (
            <button
              key={p.id}
              role="tab"
              aria-selected={p.id === selected}
              onClick={() => setSelected(p.id)}
              className={cx("rounded-full px-2.5 py-0.5 font-mono text-[12px] ring-1 ring-line", p.id === selected ? "bg-accent-soft text-accent-text" : "bg-hover text-fg-2 hover:text-fg")}
            >
              {p.id}
            </button>
          ))}
        </div>
      )}
      <ErrorNote error={detail.data ? null : detail.error} />
      {detail.data && detail.data.id === selected ? <RunForm key={selected} detail={detail.data} /> : !detail.error && <p className="text-[13px] text-fg-3">Loading the persona…</p>}
    </div>
  );
}

function RunForm({ detail }: { detail: RunPersonaDetail }) {
  const plan = useMemo(() => formPlan(detail.inputSchema), [detail.inputSchema]);
  const fields = plan.mode === "form" ? plan.fields : [];
  const [mode, setMode] = useState<"form" | "json">(plan.mode);
  const [values, setValues] = useState<FormValues>(() => initialValues(fields));
  const [json, setJson] = useState(() => JSON.stringify(plan.mode === "form" ? formInput(fields, initialValues(fields)).input : {}, null, 2));
  const [forMe, setForMe] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const [refusal, setRefusal] = useState<RunProblemBody | null>(null);
  const startRun = useStartRun();
  const starting = startRun.isPending;
  // The run of this form: its states are in the query cache (`keys.run`), where the live view writes them.
  const [runId, setRunId] = useState<string | null>(null);
  const run = useQuery({ ...runQuery(runId ?? ""), enabled: runId !== null }).data ?? null;
  const me = useIdentity().principal;

  const toJson = () => {
    setJson(JSON.stringify(formInput(fields, values).input, null, 2));
    setMode("json");
  };

  const start = async () => {
    setRefusal(null);
    const made = mode === "form" ? formInput(fields, values) : jsonInput(json);
    const found = made.problems.length ? made.problems : inputProblems(detail.inputSchema, made.input);
    setProblems(found);
    if (found.length) return;
    try {
      const subject = forMe && me?.startsWith("user:") ? me.slice(5) : null;
      const started = await startRun.mutateAsync({ body: runRequest(detail.agent, detail.id, made.input, subject), key: newRequestId() });
      setRunId(started.id);
    } catch (cause) {
      setRefusal(cause instanceof RunProblem ? cause.problem : { status: 0, code: "network", detail: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  return (
    <div className="space-y-3" data-testid="run-form">
      <p className="text-[13px] text-fg-2">{detail.description}</p>
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-fg-3">
        <span>Time limit {duration(detail.limits.timeoutSeconds * 1000)}</span>
        {detail.limits.maxTurns && <span>· at most {detail.limits.maxTurns} turns</span>}
        {detail.model && <span>· model {detail.model}</span>}
        <span className="ml-auto" />
        {plan.mode === "form" &&
          (mode === "form" ? (
            <Button variant="ghost" className="h-7" onClick={toJson} data-testid="run-edit-json"><Braces className="size-3.5" /> Edit as JSON</Button>
          ) : (
            <Button variant="ghost" className="h-7" onClick={() => setMode("form")} data-testid="run-edit-form"><ListChecks className="size-3.5" /> Edit as form</Button>
          ))}
      </div>
      {plan.mode === "json" && <p className="text-[12px] text-fg-3" data-testid="run-json-reason">{plan.reason} Write the input as JSON.</p>}
      {mode === "form" ? (
        <RunFields fields={fields} values={values} onChange={(name, value) => setValues((v) => ({ ...v, [name]: value }))} />
      ) : (
        <label className="block space-y-1.5">
          <span className="block text-[12px] font-semibold text-fg-2">Input (JSON)</span>
          <textarea aria-label="Input (JSON)" className={cx(inputClass, "min-h-40 font-mono text-[12px]")} value={json} onChange={(e) => setJson(e.target.value)} spellCheck={false} data-testid="run-json" />
        </label>
      )}
      <label className="flex items-start gap-2 text-[13px] text-fg-2">
        <input type="checkbox" className="mt-0.5" checked={forMe} onChange={(e) => setForMe(e.target.checked)} />
        <span>
          Run as my work (on-behalf-of): the run uses your logins in Sand and only the repositories of its input, and the agent
          may ask you a question here. Clear it to run as the agent.
        </span>
      </label>
      {problems.length > 0 && (
        <div className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger" data-testid="run-input-problems">
          The input does not match the input schema. Correct it, then start the run:
          <ul className="mt-1 list-disc pl-5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      )}
      {refusal && <Refusal problem={refusal} />}
      <div className="flex items-center gap-2">
        <Button variant="primary" onClick={() => void start()} disabled={starting || (run !== null && !isTerminal(run.status))} data-testid="run-start">
          {starting ? <LoaderCircle className="size-3.5 animate-spin" /> : <Play className="size-3.5" />} Start a run
        </Button>
        {run && !isTerminal(run.status) && <span className="text-[12px] text-fg-3">One run at a time from this form.</span>}
      </div>
      {run && <LiveRun key={run.id} run={run} outputSchema={detail.outputSchema} />}
    </div>
  );
}

/** The form fields of an input schema. */
export function RunFields({ fields, values, onChange }: { fields: FormField[]; values: FormValues; onChange: (name: string, value: string) => void }) {
  if (fields.length === 0) return <p className="text-[13px] text-fg-3">The input has no fields.</p>;
  return (
    <div className="space-y-3">
      {fields.map((f) => {
        const id = `run-field-${f.name}`;
        const value = values[f.name] ?? "";
        const set = (text: string) => onChange(f.name, text);
        return (
          <div key={f.name} className="space-y-1" data-testid="run-field">
            <label htmlFor={id} className="block text-[12px] font-semibold text-fg-2">
              {f.label}
              {f.required ? <span className="text-danger" title="Required"> *</span> : <span className="font-normal text-fg-3"> (optional)</span>}
            </label>
            {f.kind === "boolean" ? (
              <input id={id} type="checkbox" checked={value === "true"} onChange={(e) => set(e.target.checked ? "true" : "")} />
            ) : f.kind === "enum" ? (
              <select id={id} className={inputClass} value={value} onChange={(e) => set(e.target.value)}>
                <option value="">{f.required ? "Select a value" : "(none)"}</option>
                {f.options!.map((o) => <option key={o} value={o}>{typeof JSON.parse(o) === "string" ? JSON.parse(o) : o}</option>)}
              </select>
            ) : f.kind === "textarea" || f.kind === "list" ? (
              <textarea id={id} className={cx(inputClass, "min-h-20")} value={value} onChange={(e) => set(e.target.value)} placeholder={f.kind === "list" ? "One value on each line" : undefined} />
            ) : (
              <input id={id} className={inputClass} inputMode={f.kind === "text" ? undefined : "decimal"} value={value} onChange={(e) => set(e.target.value)} />
            )}
            {f.description && <p className="text-[12px] text-fg-3">{f.description}</p>}
          </div>
        );
      })}
    </div>
  );
}

function Refusal({ problem }: { problem: RunProblemBody }) {
  const text = problemText(problem);
  return (
    <div className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger" role="alert" data-testid="run-refusal">
      <div className="font-semibold">The run did not start: {text.title}</div>
      {text.problems.length > 0 && <ul className="mt-1 list-disc pl-5">{text.problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      {text.next && <div className="mt-1 text-fg-2">{text.next}</div>}
    </div>
  );
}

/** A run that the form started: polls it until it ends, and writes each new state into the query cache. */
function LiveRun({ run, outputSchema }: { run: RunView; outputSchema: Record<string, unknown> | null }) {
  const queryClient = useQueryClient();
  const cancelRun = useCancelRun();
  const [error, setError] = useState<Error | null>(null);
  const cancelling = cancelRun.isPending;
  const runId = run.id;
  useEffect(() => {
    const stop = new AbortController();
    const setRun = (next: RunView) => queryClient.setQueryData<RunView>(keys.run(next.id), next);
    void (async () => {
      let current = queryClient.getQueryData<RunView>(keys.run(runId));
      while (current && !isTerminal(current.status) && !stop.signal.aborted) {
        await whenVisible(stop.signal);
        const began = Date.now();
        try {
          current = await api.run(current.id, 20, stop.signal);
          if (!stop.signal.aborted) setRun(current);
        } catch (cause) {
          if (stop.signal.aborted) return;
          setError(cause instanceof Error ? cause : new Error(String(cause)));
          return;
        }
        // A queued run answers the long poll at once: ask again after 2 s, not in a tight loop.
        if (Date.now() - began < 1000) await pause(2000, stop.signal);
      }
    })();
    return () => stop.abort();
  }, [runId, queryClient]);

  const cancel = async () => {
    try {
      // The answer is the run's new state: it goes into the cache (queries.ts, useCancelRun).
      await cancelRun.mutateAsync(run.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
    }
  };

  return (
    <div className="space-y-2">
      <RunResult run={run} outputSchema={outputSchema} />
      {!isTerminal(run.status) && (
        <Button variant="danger" onClick={() => void cancel()} disabled={cancelling} data-testid="run-cancel"><Ban className="size-3.5" /> Cancel the run</Button>
      )}
      <ErrorNote error={error ? `The run's state could not be read: ${error.message}. Reload the page to read it again.` : null} />
    </div>
  );
}

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });

const json = (value: unknown) => JSON.stringify(value, null, 2);

/** The state of a run: status, output with its check against the output schema, partial outputs, error, usage, session. */
export function RunResult({ run, outputSchema }: { run: RunView; outputSchema: Record<string, unknown> | null }) {
  const done = isTerminal(run.status);
  const check = run.result ? outputCheck(outputSchema, run.result.output) : null;
  const partial = !run.result && (Object.keys(run.outputs).length > 0 || run.invalid.length > 0);
  return (
    <section className="space-y-2 rounded-lg bg-hover p-3 ring-1 ring-line" data-testid="run-result" aria-live="polite">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        {run.status === "succeeded" ? <CircleCheck className="size-4 text-ok" /> : done ? <CircleX className="size-4 text-danger" /> : <LoaderCircle className="size-4 animate-spin text-accent" />}
        <span className="font-semibold" data-testid="run-status">{STATUS_TEXT[run.status]}</span>
        <span className="font-mono text-[12px] text-fg-3">{run.id}</span>
        {run.identity.mode === "on-behalf-of" && <span className="text-[12px] text-fg-3">· your work</span>}
        {run.resumes > 0 && <span className="text-[12px] text-fg-3">· {run.resumes} resume{run.resumes === 1 ? "" : "s"}</span>}
      </div>
      {run.questions?.waiting && !done && <RunQuestions run={run} questions={run.questions.waiting.questions} />}
      {run.result && check && (
        <div className="space-y-1">
          <div className={cx("text-[12px] font-semibold", check.valid ? "text-ok" : "text-danger")} data-testid="run-output-check">
            {check.valid ? "The output matches the output schema." : "The output does not match the output schema:"}
          </div>
          {!check.valid && <ul className="list-disc pl-5 text-[12px] text-danger">{check.problems.map((p) => <li key={p}>{p}</li>)}</ul>}
          <pre className="scroll-thin max-h-96 overflow-auto rounded-md bg-code p-3 font-mono text-[12px] ring-1 ring-line" data-testid="run-output">{json(run.result.output)}</pre>
        </div>
      )}
      {partial && (
        <div className="space-y-1 text-[12px]">
          <div className="font-semibold text-fg-2">Outputs so far{run.missing.length ? ` (missing: ${run.missing.join(", ")})` : ""}</div>
          <pre className="scroll-thin max-h-64 overflow-auto rounded-md bg-code p-3 font-mono ring-1 ring-line">{json(run.outputs)}</pre>
          {run.invalid.map((i) => <div key={i.field} className="text-danger">{i.field}: {i.problems.join("; ")}</div>)}
        </div>
      )}
      {run.error && (
        <div className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger" data-testid="run-error">
          <div><span className="font-mono text-[12px]">{run.error.code}</span>: {run.error.message}</div>
          <div className="mt-1 text-fg-2">{runErrorNext(run.error.code, run.error.retryable)}</div>
        </div>
      )}
      {run.usage && Object.keys(run.usage).length > 0 && (
        <div className="text-[12px] text-fg-3" data-testid="run-usage">Usage: {Object.entries(run.usage).map(([k, v]) => `${k} ${v}`).join(", ")}</div>
      )}
      <div className="text-[12px] text-fg-3" data-testid="run-session">
        {run.session ? (
          run.session.url ? (
            <a href={run.session.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-semibold text-accent-text hover:underline">
              Open the Sand session <ExternalLink className="size-3" />
            </a>
          ) : (
            <>Sand session <span className="font-mono">{run.session.id}</span> (this deployment has no link to Sand's web app)</>
          )
        ) : (
          !done && "The Sand session starts soon."
        )}
        {run.session && run.identity.mode === "service" && <span> · The agent owns this session in Sand: Sand may not show it to you.</span>}
      </div>
    </section>
  );
}

/** The agent waits for the run's person: its open questions, each with a form. Agent Plane checks who may answer. */
function RunQuestions({ run, questions }: { run: RunView; questions: NonNullable<NonNullable<RunView["questions"]>["waiting"]>["questions"] }) {
  const answer = useAnswerRunQuestion(run.id);
  return (
    <div className="space-y-1" data-testid="run-questions">
      <div className="text-[12px] font-semibold text-accent-text">The agent waits for your answer. The run waits up to 7 days; its time limit stops while it waits.</div>
      {questions.map((q) => (
        <QuestionCard key={q.id} question={q} agentId={run.agent} agentDisplay={run.agent} canAnswer parked={false} send={(questionId, body) => answer.mutateAsync({ questionId, body })} />
      ))}
    </div>
  );
}
