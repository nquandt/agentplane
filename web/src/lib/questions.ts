// The agent's questions in a conversation (docs/api.md, "Questions of the agent"): the parts of the answer form, and
// the body of `POST /v1/conversations/{id}/questions/{question}`. No React here, so that the tests run with bun.
import type { Question } from "./types.ts";

/** One part of the answer form: a question of the request, or a field of the agent's HTML form. */
export interface AnswerPart {
  /** The key of the answer: the field name of a form, else the index of the question. */
  key: string;
  label: string;
  /** The choices; empty: free text only. */
  options: { value: string; label: string }[];
  multi: boolean;
  /** True: a value that is not an option is valid (an "Other" text box, or a text field). */
  free: boolean;
  multiline: boolean;
  required: boolean;
  defaults: string[];
}

/** The parts of the form of a question, in order. */
export function answerParts(question: Question): AnswerPart[] {
  if (question.form) {
    return question.form.fields.map((field) => ({
      key: field.name,
      label: field.label || field.name,
      options: field.kind === "choice" ? (field.options ?? []) : [],
      multi: field.multi,
      free: field.kind === "text" || field.other,
      multiline: field.multiline,
      required: field.required,
      defaults: field.defaults,
    }));
  }
  if (question.questions.length > 0) {
    return question.questions.map((entry, index) => ({
      key: String(index),
      label: entry.header ? `${entry.header}: ${entry.text}` : entry.text,
      options: entry.options.map((option) => ({ value: option, label: option })),
      multi: entry.multiSelect,
      free: question.allowOther || entry.options.length === 0,
      multiline: false,
      required: entry.optional !== true,
      defaults: entry.defaults ?? [],
    }));
  }
  // One question: the title, with the options of the request.
  return [
    {
      key: "0",
      label: question.title,
      options: question.options.map((option) => ({ value: option, label: option })),
      multi: false,
      free: question.allowOther || question.options.length === 0,
      multiline: question.options.length === 0,
      required: true,
      defaults: [],
    },
  ];
}

/** What a person chose for each part: the options, and the free text. */
export interface PartState {
  chosen: string[];
  other: string;
}

export function initialState(parts: AnswerPart[]): Record<string, PartState> {
  const state: Record<string, PartState> = {};
  for (const part of parts) {
    const options = new Set(part.options.map((option) => option.value));
    const chosen = part.defaults.filter((value) => options.has(value));
    const other = part.defaults.find((value) => !options.has(value)) ?? "";
    state[part.key] = { chosen, other };
  }
  return state;
}

/** The values of one part: the chosen options, then the free text when there is one. */
export function partValues(part: AnswerPart, state: PartState | undefined): string[] {
  const values = [...(state?.chosen ?? [])];
  const other = state?.other.trim() ?? "";
  if (part.free && other) values.push(other);
  return part.multi ? values : values.slice(-1);
}

/** The first part that needs a value and has none, or null. Sand checks the answer again (`400 invalid_answer`). */
export function missingPart(parts: AnswerPart[], state: Record<string, PartState>): AnswerPart | null {
  return parts.find((part) => part.required && partValues(part, state[part.key]).length === 0) ?? null;
}

/** The body of the answer: `fields` by name for a form, else one value list for each question. */
export function answerBody(question: Question, parts: AnswerPart[], state: Record<string, PartState>, clientRequestId: string) {
  if (question.form) {
    const fields: Record<string, string | string[]> = {};
    for (const part of parts) {
      const values = partValues(part, state[part.key]);
      if (values.length > 0) fields[part.key] = part.multi ? values : values[0]!;
    }
    return { clientRequestId, fields };
  }
  return { clientRequestId, values: parts.map((part) => partValues(part, state[part.key])) };
}
