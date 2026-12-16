/**
 * The life of a run on Sand (docs/runs.md, "The life of a run"). A run moves on when someone reads it (GET, `?wait=`,
 * cancel) and at each sweep of the active runs (every few seconds while Agent Plane is up).
 *
 * - queued: the row is stored. Then the Sand session is made and the prompt is sent, each with a stable
 *   `clientRequestId`, so that a crash between the steps is mended at the next read.
 * - running: the prompt is in Sand. The agent sets its outputs with the output tools (src/runs/tools.ts; platform
 *   ADR 0013 amendment 6), or, in `message` mode, its last message is read as the output (amendment 3). At the end
 *   of each turn Agent Plane checks the whole output: complete is `succeeded`; else a hint, until the persona's cap
 *   of hints with no progress, then `no_output` or `output_invalid` with the partial outputs kept.
 * - The deadline is Agent Plane's: at each read after `deadlineAt`, the run is `timed_out` and the turn is stopped.
 *   With `sessionLimits` (Sand S5) Sand stops it too, also when nobody reads the run.
 * - resuming (amendment 8): a turn that failed (not at a limit), a Sand session that is gone, or a session with no
 *   activity for `inactivitySeconds` (Sand's event cursor is the heartbeat; an output tool call counts too) is
 *   resumed: a resume prompt in the same session, or in a new one when the session is gone, with the outputs that are
 *   set. At most `MAX_RESUMES`; then `failed` with the code of the last error. A resume does not move the deadline.
 * - The end (`succeeded`, `failed`, `cancelled`, `timed_out`): the outputs are stored first. Then the session is
 *   archived and the run's sandbox is deleted (`sandboxCleanup`; `keep` keeps it). A run that can still resume is
 *   not at its end, so its sandbox stays. A failed delete does not change the run: it is `sandboxCleanup: "failed"`,
 *   and the sweep tries again, up to `MAX_CLEANUP_ATTEMPTS` tries in all.
 */
import type { SessionPolicy } from "./policy.ts";
import { questionView, type QuestionView } from "../questions.ts";
import type { SandClient, SandItem, SandMcpServer, SandOwner, SandStoredItem } from "../sand.ts";
import { SandError } from "../sand.ts";
import { validateJson, type JsonSchema } from "./json-schema.ts";
import { hintPrompt, resumePrompt, type OutputMode } from "./instructions.ts";
import { outputFields, outputState, type Invalid } from "./tools.ts";
import { isTerminal, type RunError, type RunRecord, type RunStore, type SandboxCleanup } from "./store.ts";

/** The longest `?wait=`, as for messages. */
export const MAX_WAIT_SECONDS = 25;
/** Resumes of one run (R-10). */
export const MAX_RESUMES = 2;
/** A running turn with no Sand activity for this long is stopped and resumed (R-11). */
/** How long a run waits for its person's answer (questions route `owner`) before it fails as `unanswered`. */
export const ANSWER_WAIT_SECONDS = 7 * 86_400;

export const INACTIVITY_SECONDS = 300;
/** Tries to delete the sandbox of a finished run: the first at the end, the rest at the sweeps. */
export const MAX_CLEANUP_ATTEMPTS = 5;

/** At a run's end: delete its sandbox (default), or keep it for debugging (`AGENTPLANE_RUN_SANDBOX_CLEANUP`). */
export type SandboxCleanupMode = "delete" | "keep";

export interface RunSession {
  instructions: string;
  output: JsonSchema;
  /** How the agent gives its output: output tools, or the last message (src/runs/instructions.ts). */
  mode: OutputMode;
  /** The cap of hints with no progress (`limits.hints` of the persona). */
  hints: number;
  mcp?: { servers: Record<string, SandMcpServer> };
  labels: Record<string, string>;
  title: string;
  /** Sand's session policy (R-15): always sent for a run. */
  policy: SessionPolicy;
}

export interface EngineOptions {
  store: RunStore;
  sand: SandClient;
  /** The session settings of a run: from the registry of now (a reload can change the persona). */
  session: (run: RunRecord) => RunSession | null;
  now?: () => Date;
  /** Send `limits` to Sand (S5). Off by default: an older Sand refuses the field. */
  sessionLimits?: boolean;
  /** Called after each change of a run, with the run before the change. */
  onChange?: (run: RunRecord, before: RunRecord) => void | Promise<void>;
  /** No Sand activity for this long: stop the turn and resume (default `INACTIVITY_SECONDS`). */
  inactivitySeconds?: number;
  /** How long a run waits for its person's answer (route `owner`); default ANSWER_WAIT_SECONDS. */
  answerWaitSeconds?: number;
  /** At a run's end: delete its sandbox (default `delete`), or keep it. */
  sandboxCleanup?: SandboxCleanupMode;
  /** Where a failed sandbox delete is logged (default `console.error`). */
  log?: (line: string) => void;
}

/**
 * Whose work the calls of a run are, in Sand (sand docs/agent-host.md, sections 3 and 15; platform ADR 0015, decision
 * 2). The same on every call of the run:
 * - the owner: the agent (`x-sand-owner: agent:<identity>`), or the person of a run that a person owns (R-7;
 *   `x-sand-on-behalf-of: <object ID>`);
 * - `via`: the service that called Agent Plane (`service:<app ID>`), the origin. None when a person called Agent Plane
 *   (its own web app): Agent Plane is then the origin.
 */
export const sandOwner = (run: Pick<RunRecord, "caller" | "identity" | "owner">): SandOwner => ({
  identity: run.identity,
  onBehalfOf: run.owner ? run.owner.slice("user:".length) : null,
  via: run.caller.startsWith("service:") ? [run.caller] : [],
});

/**
 * The actor of the calls to Sand that Agent Plane makes for a run: who asked (ADR 0015 gap 4). Sand takes only
 * `user:<object ID>` or `agent:<id>` (sand docs/agent-host.md, "The actor"). For a service, the person that it names
 * in `requestedBy`; else the person who owns the run, else the agent itself (the service is in `x-via`). A person
 * who calls Agent Plane is the actor.
 */
export const actorOf = (run: Pick<RunRecord, "caller" | "identity" | "requestedBy" | "owner">): string =>
  run.caller.startsWith("service:") ? (run.requestedBy ?? run.owner ?? `agent:${run.identity}`) : run.caller;

/**
 * The display name of the actor: a person's own name when the person called; the service's name (or principal) when
 * the agent acts for a service; none for a person that a service names (Agent Plane does not know the name).
 */
export const actorNameOf = (run: Pick<RunRecord, "caller" | "callerName" | "identity" | "requestedBy" | "owner">): string | null => {
  if (!run.caller.startsWith("service:")) return run.callerName;
  return actorOf(run).startsWith("agent:") ? (run.callerName ?? run.caller) : null;
};

/**
 * Sand's refusals of a run (sand docs/agent-host.md section 15, "Errors"), as run errors that say what to do. Null:
 * another error.
 */
function refusal(run: RunRecord, error: SandError): RunError | null {
  const origin = run.caller.startsWith("service:") ? `the service ${run.callerName ? `"${run.callerName}" (${run.caller})` : run.caller}` : "Agent Plane";
  const appId = run.caller.startsWith("service:") ? run.caller.slice("service:".length) : "agentplane";
  switch (error.code) {
    case "grant_required":
      return {
        code: "grant_required",
        message: `the person has no grant in Sand for ${origin} (never granted, revoked or ended): the person grants it in Sand (Settings → Services, or "sand services grant ${appId}"), then starts the run again. Sand: ${error.message}`,
      };
    case "login_required":
      return {
        code: "login_required",
        message: `the person has no valid model login, or no Git login for a repository of the run, in Sand: the person signs in to Sand (for example "sand login github-copilot" and "sand login github"), then starts the run again. The agent's logins are never used for a person. Sand: ${error.message}`,
      };
    case "policy_required":
      return { code: "policy_required", message: `Sand needs the Git policy and the repository list of a person's run: ${error.message}` };
    case "forbidden":
      return { code: "forbidden", message: `Sand refused the run: ${error.message}` };
    default:
      return null;
  }
}

export async function stableId(scope: string, value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${scope}\n${value}`));
  return `ap-${Buffer.from(digest).toString("hex").slice(0, 32)}`;
}

/**
 * `message` mode: read the last message as the whole output, and set each valid field (a field that is not valid
 * keeps its earlier value and gets its problems). A message that is not one JSON object changes no output.
 */
export function readMessage(output: JsonSchema, text: string, outputs: Record<string, unknown> | null, invalid: Invalid | null): { outputs: Record<string, unknown>; invalid: Invalid } {
  const nextOutputs = { ...(outputs ?? {}) };
  const nextInvalid: Invalid = { ...(invalid ?? {}) };
  delete nextInvalid.message;
  const parsed = parseOutput(text);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    nextInvalid.message = [parsed.ok ? "the message is not one JSON object" : parsed.problem];
    return { outputs: nextOutputs, invalid: nextInvalid };
  }
  const value = parsed.value as Record<string, unknown>;
  const fields = new Map(outputFields(output).map((field) => [field.name, field]));
  for (const name of Object.keys(value)) {
    if (!fields.has(name)) nextInvalid.message = [...(nextInvalid.message ?? []), `/${name}: not an output of this run`];
  }
  for (const [name, field] of fields) {
    if (!(name in value)) continue;
    const problems = validateJson(field.schema, value[name], `/${name}`);
    if (problems.length > 0) nextInvalid[name] = problems.slice(0, 20);
    else {
      nextOutputs[name] = value[name];
      delete nextInvalid[name];
    }
  }
  return { outputs: nextOutputs, invalid: nextInvalid };
}

/** The output of a message: one JSON value, with an optional code fence around it. */
export function parseOutput(text: string): { ok: true; value: unknown } | { ok: false; problem: string } {
  let body = text.trim();
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/i.exec(body);
  if (fence) body = fence[1]!.trim();
  if (!body) return { ok: false, problem: "the message is empty" };
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    return { ok: false, problem: "the message is not one JSON value (no other text, no code fence)" };
  }
}

const isAssistant = (item: SandItem): item is { kind: "assistant_message"; id: string; text: string } => item.kind === "assistant_message";

export class RunEngine {
  private readonly now: () => Date;
  /** The cleanups under way, by run ID: the sweep does not start a second one. */
  private readonly cleaning = new Map<string, Promise<void>>();

  constructor(private readonly options: EngineOptions) {
    this.now = options.now ?? (() => new Date());
  }

  private async save(run: RunRecord, patch: Partial<RunRecord>): Promise<RunRecord> {
    const next = await this.options.store.update(run.id, { ...patch, updatedAt: this.now().toISOString() });
    await this.options.onChange?.(next, run);
    return next;
  }

  /**
   * The end of the run. The row (with the outputs) is stored first; then, in the background, the session is archived
   * and the sandbox deleted. Only here: a run that resumes never comes this way, so it keeps its sandbox.
   */
  private async finish(run: RunRecord, status: RunRecord["status"], patch: Partial<RunRecord> = {}): Promise<RunRecord> {
    const sandboxId = patch.sandboxId === undefined ? run.sandboxId : patch.sandboxId;
    const cleanup: SandboxCleanup | null = sandboxId ? (this.options.sandboxCleanup === "keep" ? "kept" : "pending") : null;
    const next = await this.save(run, { ...patch, status, finishedAt: this.now().toISOString(), sandboxCleanup: cleanup });
    if (next.sessionId || cleanup === "pending") this.track(next.id, this.close(next));
    return next;
  }

  /** Keep a cleanup in `cleaning` while it runs. It never rejects: an error (the store) is logged. */
  private track(id: string, work: Promise<void>): Promise<void> {
    const done = work
      .catch((error) => (this.options.log ?? console.error)(`agentplane: the cleanup of run ${id} failed: ${error instanceof Error ? error.message : error}`))
      .finally(() => this.cleaning.delete(id));
    this.cleaning.set(id, done);
    return done;
  }

  /** Archive the session (best effort), then delete the sandbox when that is to do. */
  private async close(run: RunRecord) {
    if (run.sessionId) await this.archive(run);
    if (run.sandboxCleanup === "pending") await this.deleteSandbox(run);
  }

  /**
   * Delete the sandbox of a finished run. Sand's 404 (gone already) is done too. A failure is logged and kept on
   * the run (`sandboxCleanup: "failed"`); the run's status does not change.
   */
  private async deleteSandbox(run: RunRecord) {
    const current = await this.options.store.get(run.id);
    if (!current || !isTerminal(current.status) || !current.sandboxId) return;
    const attempts = current.sandboxCleanupAttempts + 1;
    try {
      await this.options.sand.deleteSandbox({ ...sandOwner(current), sandboxId: current.sandboxId, actor: actorOf(current) });
    } catch (error) {
      if (!(error instanceof SandError && error.status === 404)) {
        const message = error instanceof Error ? error.message : String(error);
        const last = attempts >= MAX_CLEANUP_ATTEMPTS;
        (this.options.log ?? console.error)(
          `agentplane: the delete of sandbox ${current.sandboxId} of run ${current.id} failed (try ${attempts} of ${MAX_CLEANUP_ATTEMPTS}${last ? ", the last; Sand's idle stop stops it" : ""}): ${message}`,
        );
        await this.save(current, { sandboxCleanup: "failed", sandboxCleanupAttempts: attempts, sandboxCleanupError: message.slice(0, 500) });
        return;
      }
    }
    await this.save(current, { sandboxCleanup: "deleted", sandboxCleanupAttempts: attempts, sandboxCleanupError: null });
  }

  /**
   * The sweep: try again the sandbox deletes that failed (or that a restart cut off), each up to
   * `MAX_CLEANUP_ATTEMPTS` tries in all. A delete under way is left alone.
   */
  async retryCleanups(): Promise<void> {
    for (const run of await this.options.store.cleanupDue(MAX_CLEANUP_ATTEMPTS)) {
      if (this.cleaning.has(run.id)) continue;
      // A pending row with no try was cut off before its archive too.
      await this.track(run.id, run.sandboxCleanup === "pending" && run.sandboxCleanupAttempts === 0 ? this.close(run) : this.deleteSandbox(run));
    }
  }

  /** Wait for the cleanups under way (tests). */
  async settled(): Promise<void> {
    while (this.cleaning.size > 0) await Promise.all([...this.cleaning.values()]);
  }

  private fail(run: RunRecord, status: "failed" | "timed_out", error: RunError, patch: Partial<RunRecord> = {}): Promise<RunRecord> {
    return this.finish(run, status, { ...patch, error });
  }

  private async archive(run: RunRecord) {
    try {
      await this.options.sand.archiveSession({ ...sandOwner(run), sessionId: run.sessionId!, actor: actorOf(run) });
    } catch {
      // Best effort: Sand stops an idle sandbox by itself.
    }
  }

  /** Stop the turn of the run: interrupt a processing prompt, else remove a queued one. Errors are ignored. */
  private async stop(run: RunRecord) {
    if (!run.sessionId || !run.promptId) return;
    const sand = this.options.sand;
    try {
      await sand.interrupt({ ...sandOwner(run), sessionId: run.sessionId, actor: actorOf(run), clientRequestId: await stableId("run-stop", `${run.id}/${run.promptId}`) });
    } catch (error) {
      if (!(error instanceof SandError && error.status === 409)) return;
      try {
        await sand.cancelPrompt({ ...sandOwner(run), sessionId: run.sessionId, promptId: run.promptId, actor: actorOf(run) });
      } catch {
        // The prompt ended meanwhile.
      }
    }
  }

  /** Make the Sand session and send the first prompt. Safe to repeat (stable request IDs). */
  private async start(run: RunRecord, prompt: string): Promise<RunRecord> {
    const session = this.options.session(run);
    if (!session) return this.fail(run, "failed", { code: "internal", message: `the persona "${run.persona}" of the agent "${run.agent}" is gone from the registry` });
    const sand = this.options.sand;
    try {
      if (!run.sessionId) {
        const ref = await sand.createSession({
          ...sandOwner(run),
          actor: actorOf(run),
          actorName: actorNameOf(run),
          title: session.title,
          labels: session.labels,
          instructions: session.instructions,
          ...(session.mcp ? { mcp: session.mcp } : {}),
          policy: session.policy,
          // Route "owner": Agent Plane is the parent of the agent's questions and the run's person answers them
          // (POST /v1/runs/{id}/answers). Else the run has no channel for them: the agent decides and reports.
          questions: { route: run.questions === "owner" ? "parent" : "off" },
          ...(run.model ? { model: run.model } : {}),
          // A run that waits for its person's answer: Agent Plane stops the deadline while it waits, Sand cannot. Sand
          // gets the turn limit only; Agent Plane enforces the time.
          ...(this.options.sessionLimits && (run.questions !== "owner" || run.maxTurns)
            ? { limits: { ...(run.questions === "owner" ? {} : { timeoutSeconds: run.timeoutSeconds }), ...(run.maxTurns ? { maxTurns: run.maxTurns } : {}) } }
            : {}),
          clientRequestId: await stableId("run-session", run.resumes === 0 ? run.id : `${run.id}/r${run.resumes}`),
        });
        run = await this.save(run, { sessionId: ref.sessionId, sandboxId: ref.sandboxId || null, activitySeq: 0 });
      }
      if (!run.promptId) {
        const resume = run.resumes > 0;
        const { promptId } = await sand.sendPrompt({
          ...sandOwner(run),
          sessionId: run.sessionId!,
          actor: actorOf(run),
          actorName: actorNameOf(run),
          content: resume ? resumePrompt(run.input, outputState(session.output, run.outputs, run.invalid), run.error?.message ?? "", session.mode) : prompt,
          clientRequestId: await stableId("run-prompt", resume ? `${run.id}/r${run.resumes}` : `${run.id}/0`),
        });
        const now = this.now().toISOString();
        run = await this.save(run, { promptId, status: "running", error: null, startedAt: run.startedAt ?? now, activityAt: now });
      }
      return run;
    } catch (error) {
      // Sand is down or busy: the run stays queued, and the next read tries again (same request IDs).
      if (error instanceof SandError && (error.status >= 500 || error.status === 429)) return run;
      // A person's run (R-7): Sand's refusal says what the person or the operator must do.
      const refused = run.owner && error instanceof SandError ? refusal(run, error) : null;
      if (refused) return this.fail(run, "failed", refused);
      const message = error instanceof Error ? error.message : String(error);
      return this.fail(run, "failed", { code: "internal", message: `Sand refused the run: ${message}` });
    }
  }

  /** Move a run on, as far as Sand's state allows now. `prompt` is the first prompt (made from the input). */
  async advance(run: RunRecord, prompt: string): Promise<RunRecord> {
    if (isTerminal(run.status)) return run;
    if (run.waiting) {
      // The deadline stops while the run waits for its person; the wait has its own limit.
      const limit = (this.options.answerWaitSeconds ?? ANSWER_WAIT_SECONDS) * 1000;
      if (this.now().getTime() - Date.parse(run.waiting.since) >= limit) {
        await this.stop(run);
        return this.fail(run, "failed", { code: "unanswered", message: `nobody answered the agent's question in ${Math.round(limit / 86_400_000)} days` });
      }
    } else if (this.now().getTime() >= Date.parse(run.deadlineAt)) {
      await this.stop(run);
      return this.fail(run, "timed_out", { code: "timeout", message: `the run passed its deadline (${run.timeoutSeconds} s)` });
    }
    if (run.status === "queued" || run.status === "resuming" || !run.promptId) {
      run = await this.start(run, prompt);
      if (run.status !== "running") return run;
    }
    return this.check(run);
  }

  /** The state of the run's prompt in Sand, and what it means for the run. */
  private async check(run: RunRecord): Promise<RunRecord> {
    const sand = this.options.sand;
    const who = { ...sandOwner(run), sessionId: run.sessionId!, actor: actorOf(run) };
    let status;
    try {
      ({ status } = await sand.waitPrompt({ ...who, promptId: run.promptId!, timeoutSeconds: 0 }));
    } catch (error) {
      if (error instanceof SandError && error.status === 404) return this.resume(run, { code: "internal", message: "the Sand session of the run is gone" }, true);
      return (await this.revoked(run, error)) ?? run;
    }
    if (status === "running") {
      if (run.questions === "owner") {
        const waited = await this.questions(run);
        if (waited) return waited;
      }
      return this.heartbeat(run);
    }
    if (status === "failed") {
      const transcript = await sand.transcript({ ...who, after: 0 }).catch(() => null);
      const reason = transcript?.failureError ?? "the turn failed";
      if (/deadline|turn_limit/.test(reason)) return this.fail(run, "timed_out", { code: "timeout", message: `Sand stopped the run: ${reason}` });
      return this.resume(run, { code: "provider_error", message: reason }, false);
    }
    if (status === "interrupted" || status === "cancelled") {
      if (run.cancelRequested) return this.finish(run, "cancelled", { error: { code: "cancelled", message: "the caller cancelled the run" } });
      // With S5, Sand stops a turn at the run's limits. Else someone else stopped it: resume.
      if (this.options.sessionLimits) return this.fail(run, "timed_out", { code: "timeout", message: "Sand stopped the turn" });
      return this.resume(run, { code: "internal", message: "Sand stopped the turn" }, false);
    }
    return this.output(run);
  }

  /**
   * Route `owner`: the agent's open questions. Open ones: the run waits (and shows them); the deadline and the
   * inactivity check stop. When the last one is answered: the deadline moves on by the time waited. Null: not waiting
   * (the heartbeat goes on). A failed read changes nothing this time.
   */
  private async questions(run: RunRecord): Promise<RunRecord | null> {
    let open: QuestionView[];
    try {
      const requests = await this.options.sand.requests({ ...sandOwner(run), sessionId: run.sessionId!, actor: actorOf(run), status: "open" });
      open = requests.filter((entry) => entry.status === "open" && (entry.request.kind === "question" || entry.request.kind === "choice")).map(questionView);
    } catch {
      return run.waiting ? run : null;
    }
    const now = this.now();
    if (open.length > 0) {
      const same = run.waiting && run.waiting.questions.map((q) => q.id).join() === open.map((q) => q.id).join();
      if (same) return run;
      return this.save(run, { waiting: { since: run.waiting?.since ?? now.toISOString(), questions: open } });
    }
    if (!run.waiting) return null;
    const waited = Math.max(0, now.getTime() - Date.parse(run.waiting.since));
    return this.save(run, {
      waiting: null,
      deadlineAt: new Date(Date.parse(run.deadlineAt) + waited).toISOString(),
      activityAt: now.toISOString(),
    });
  }

  /**
   * A running turn: has Sand's session moved since the last look? Sand's event cursor is the heartbeat (an output
   * tool call counts too, src/runs/tools.ts). No activity for the inactivity time: stop the turn and resume.
   */
  private async heartbeat(run: RunRecord): Promise<RunRecord> {
    let cursor: number;
    try {
      ({ cursor } = await this.options.sand.events({ ...sandOwner(run), sessionId: run.sessionId!, actor: actorOf(run), after: run.activitySeq }));
    } catch (error) {
      if (error instanceof SandError && error.status === 404) return this.resume(run, { code: "internal", message: "the Sand session of the run is gone" }, true);
      return (await this.revoked(run, error)) ?? run;
    }
    const now = this.now();
    if (cursor > run.activitySeq) return this.save(run, { activitySeq: cursor, activityAt: now.toISOString() });
    const since = Date.parse(run.activityAt ?? run.startedAt ?? run.createdAt);
    const limit = (this.options.inactivitySeconds ?? INACTIVITY_SECONDS) * 1000;
    if (now.getTime() - since < limit) return run;
    await this.stop(run);
    return this.resume(run, { code: "internal", message: `the Sand session had no activity for ${Math.round(limit / 1000)} s` }, false);
  }

  /**
   * The person revoked the grant of the origin during the run (R-7): Sand ends the sessions on that grant and answers
   * each later call with `403 grant_required`. The run fails with that error; any other error leaves it as it is.
   */
  private async revoked(run: RunRecord, error: unknown): Promise<RunRecord | null> {
    if (!run.owner || !(error instanceof SandError) || error.code !== "grant_required") return null;
    return this.fail(run, "failed", refusal(run, error)!);
  }

  /** Resume the run (amendment 8): a resume prompt in the same session, or in a new one. `start` sends it. */
  private async resume(run: RunRecord, error: RunError, newSession: boolean): Promise<RunRecord> {
    if (run.resumes >= MAX_RESUMES) return this.fail(run, "failed", { code: error.code, message: `${error.message} (after ${run.resumes} resumes)` });
    if (newSession && run.sessionId) void this.archive(run);
    run = await this.save(run, {
      status: "resuming",
      resumes: run.resumes + 1,
      promptId: null,
      error,
      ...(newSession ? { sessionId: null, sandboxId: null, activitySeq: 0 } : {}),
    });
    return this.start(run, "");
  }

  /**
   * The turn is done: check the outputs (amendment 6). Complete: the run succeeded. Else a hint, or the end at the
   * cap of hints with no progress. In `message` mode the last message is read first, and its valid fields are set.
   */
  private async output(run: RunRecord): Promise<RunRecord> {
    const session = this.options.session(run);
    if (!session) return this.fail(run, "failed", { code: "internal", message: `the persona "${run.persona}" is gone from the registry` });
    const sand = this.options.sand;
    const who = { ...sandOwner(run), sessionId: run.sessionId!, actor: actorOf(run) };
    if (session.mode === "message") {
      let items: SandStoredItem[];
      try {
        items = (await sand.transcript({ ...who, after: 0 })).items;
      } catch {
        return run;
      }
      const last = items.filter((entry) => entry.promptId === run.promptId && isAssistant(entry.item)).at(-1);
      const text = last && isAssistant(last.item) ? last.item.text : "";
      run = await this.save(run, { text, ...readMessage(session.output, text, run.outputs, run.invalid) });
    }
    const state = outputState(session.output, run.outputs, run.invalid);
    if (state.complete) return this.finish(run, "succeeded", { output: state.outputs, error: null });
    const set = Object.keys(state.outputs).length;
    // A hint counts only when no new valid output was set after it (OpenHands' stuck detector, in spirit).
    const stuck = run.stuckHints + (run.followUps > 0 && set <= run.hintMark ? 1 : 0);
    if (stuck >= session.hints) {
      const problems = [...(state.missing.length > 0 ? [`missing: ${state.missing.join(", ")}`] : []), ...Object.entries(state.invalid).map(([name, list]) => `${name}: ${list[0]}`)];
      const code = set === 0 ? "no_output" : "output_invalid";
      return this.fail(run, "failed", { code, message: `${code === "no_output" ? "no output" : "the output is not complete or not valid"} after ${run.followUps} hints: ${problems.slice(0, 5).join("; ")}` }, { stuckHints: stuck });
    }
    try {
      const { promptId } = await sand.sendPrompt({
        ...who,
        actorName: actorNameOf(run),
        content: hintPrompt(state, session.mode),
        clientRequestId: await stableId("run-prompt", `${run.id}/${run.followUps + 1}`),
      });
      return this.save(run, { promptId, followUps: run.followUps + 1, stuckHints: stuck, hintMark: set });
    } catch {
      return run;
    }
  }

  /** Long poll: advance until the run ends or `seconds` pass. */
  async wait(run: RunRecord, prompt: string, seconds: number, signal?: AbortSignal): Promise<RunRecord> {
    const until = performance.now() + Math.min(seconds, MAX_WAIT_SECONDS) * 1000;
    run = await this.advance(run, prompt);
    while (!isTerminal(run.status) && run.promptId && !signal?.aborted) {
      const left = Math.floor((until - performance.now()) / 1000);
      if (left <= 0) break;
      const deadline = Math.ceil((Date.parse(run.deadlineAt) - this.now().getTime()) / 1000);
      let status: string;
      try {
        ({ status } = await this.options.sand.waitPrompt({
          ...sandOwner(run),
          sessionId: run.sessionId!,
          actor: actorOf(run),
          promptId: run.promptId,
          timeoutSeconds: Math.max(0, Math.min(left, deadline)),
          signal,
        }));
      } catch {
        break;
      }
      const before = run.promptId;
      run = await this.advance((await this.options.store.get(run.id))!, prompt);
      // The prompt ended and the run did not move (Sand did not answer a read): the caller asks again later.
      if (status !== "running" && !isTerminal(run.status) && run.promptId === before) break;
    }
    return run;
  }

  /** Cancel: the run is `cancelled` at once; the turn is stopped and the session archived (best effort). */
  async cancel(run: RunRecord): Promise<RunRecord> {
    if (isTerminal(run.status)) return run;
    await this.stop(run);
    return this.finish(run, "cancelled", { cancelRequested: true, error: { code: "cancelled", message: "the caller cancelled the run" } });
  }
}
