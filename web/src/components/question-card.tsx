import { useMemo, useState } from "react";
import { MessageCircleQuestion } from "lucide-react";
import { newRequestId } from "@/lib/api.ts";
import { useAnswerQuestion } from "@/lib/queries.ts";
import { answerBody, answerParts, initialState, missingPart, type AnswerPart, type PartState } from "@/lib/questions.ts";
import type { Question } from "@/lib/types.ts";
import { AgentAvatar, cx } from "./ui.tsx";

/**
 * An open question of the agent, with a form for the answer. A person who cannot write in the conversation sees the
 * question with no form. The answer goes to Sand; the next poll removes the card.
 */
export function QuestionCard({
  conversationId,
  question,
  agentId,
  agentDisplay,
  canAnswer,
  parked,
  send,
}: {
  /** The chat of the question; absent when `send` answers it (a run's question). */
  conversationId?: string;
  /** Sends the answer instead of the chat's answer call (a run's question). */
  send?: (questionId: string, body: ReturnType<typeof answerBody>) => Promise<unknown>;
  question: Question;
  agentId: string;
  agentDisplay: string;
  canAnswer: boolean;
  parked: boolean;
}) {
  const parts = useMemo(() => answerParts(question), [question]);
  const [state, setState] = useState<Record<string, PartState>>(() => initialState(parts));
  const answer = useAnswerQuestion(conversationId ?? "");
  const [sendingOwn, setSendingOwn] = useState(false);
  const sending = answer.isPending || sendingOwn;
  const [error, setError] = useState<string | null>(null);
  // One request ID for each answer that the person sends: a retry of the same answer gets the first result.
  const [requestId, setRequestId] = useState(newRequestId);

  const change = (key: string, next: Partial<PartState>) => {
    setState((current) => ({ ...current, [key]: { chosen: current[key]?.chosen ?? [], other: current[key]?.other ?? "", ...next } }));
    setRequestId(newRequestId());
    setError(null);
  };

  const submit = async () => {
    const missing = missingPart(parts, state);
    if (missing) {
      setError(`Give an answer to "${missing.label}".`);
      return;
    }
    setError(null);
    try {
      // On success the card leaves the cache's timeline (queries.ts, useAnswerQuestion).
      const body = answerBody(question, parts, state, requestId);
      if (send) {
        setSendingOwn(true);
        await send(question.id, body);
      } else await answer.mutateAsync({ questionId: question.id, body });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingOwn(false);
    }
  };

  return (
    <div className="mt-3 flex gap-2.5" data-testid="question" data-question={question.id}>
      <div className="w-8 shrink-0 pt-0.5">
        <AgentAvatar name={agentDisplay} id={agentId} />
      </div>
      <div className="min-w-0 max-w-[85%] flex-1 rounded-lg border border-accent bg-theirs px-3.5 py-2.5 text-[14px] shadow-card md:max-w-[75%]">
        <div className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold text-accent-text">
          <MessageCircleQuestion className="size-3.5" /> {agentDisplay} asks
        </div>
        {(question.form || question.questions.length > 0) && <div className="mb-2 font-medium">{question.title}</div>}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (canAnswer && !sending) void submit();
          }}
          className="flex flex-col gap-3"
        >
          {parts.map((part) => (
            <PartInput key={part.key} part={part} state={state[part.key]} disabled={!canAnswer || sending} onChange={(next) => change(part.key, next)} name={`${question.id}-${part.key}`} />
          ))}
          {canAnswer ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={sending}
                className="inline-flex h-8 items-center rounded-md bg-accent px-3 text-[13px] font-semibold text-white hover:opacity-90 disabled:opacity-60"
                data-testid="answer-question"
              >
                {sending ? "Sending…" : "Send answer"}
              </button>
              {parked && <span className="text-[11px] text-fg-3">The agent's sandbox is stopped while it waits. Your answer starts it again.</span>}
            </div>
          ) : (
            <div className="text-[11px] text-fg-3">Only a person who can write in this conversation can answer.</div>
          )}
          {error && (
            <div className="text-[12px] text-danger" role="alert" data-testid="answer-error">
              Not sent: {error}
            </div>
          )}
        </form>
      </div>
    </div>
  );
}

function PartInput({ part, state, disabled, onChange, name }: { part: AnswerPart; state: PartState | undefined; disabled: boolean; onChange: (next: Partial<PartState>) => void; name: string }) {
  const chosen = state?.chosen ?? [];
  const other = state?.other ?? "";
  const toggle = (value: string) => {
    if (part.multi) onChange({ chosen: chosen.includes(value) ? chosen.filter((entry) => entry !== value) : [...chosen, value] });
    // One value: an option clears the free text.
    else onChange({ chosen: [value], other: "" });
  };
  const TextBox = part.multiline ? "textarea" : "input";
  return (
    <fieldset className="flex flex-col gap-1.5" disabled={disabled}>
      <legend className="mb-1 text-[13px] text-fg">
        {part.label}
        {part.required && <span className="text-danger"> *</span>}
      </legend>
      {part.options.map((option) => (
        <label key={option.value} className="flex cursor-pointer items-center gap-2 text-[13px]">
          <input type={part.multi ? "checkbox" : "radio"} name={name} checked={chosen.includes(option.value)} onChange={() => toggle(option.value)} />
          {option.label}
        </label>
      ))}
      {part.free && (
        <TextBox
          className={cx("w-full rounded-md bg-surface px-2.5 py-1.5 text-[13px] ring-1 ring-line focus:outline-none focus:ring-accent", part.multiline && "min-h-16")}
          placeholder={part.options.length > 0 ? "Other (type your own)" : "Your answer"}
          value={other}
          aria-label={part.options.length > 0 ? `${part.label}: other` : part.label}
          onChange={(e) => onChange(part.multi ? { other: e.target.value } : { other: e.target.value, chosen: e.target.value.trim() ? [] : chosen })}
        />
      )}
    </fieldset>
  );
}
