import { z } from "zod";
import type { SandFormField, SandQuestion, SandRequest } from "./sand.ts";

// The agent's questions and the answers of a person (Sand E6, route `parent`): shared by conversations (src/api.ts)
// and runs with the question route `owner` (src/runs/api.ts).

const RequestId = z.string().min(1).max(200);
const AnswerValue = z.union([z.string().max(10_000), z.array(z.string().max(10_000)).max(100)]);
export const AnswerBody = z
  .object({
    clientRequestId: RequestId,
    /** One value list for each question of the request, in order. */
    values: z.array(z.array(z.string().max(10_000)).max(100)).max(50).optional(),
    /** By question ID (or number, from 1), or by form field name. */
    fields: z.record(z.string().max(200), AnswerValue).optional(),
  })
  .strict()
  .refine((input) => input.values !== undefined || input.fields !== undefined, { message: "give values or fields" });

/** The agent's question as a conversation shows it (docs/api.md, `Question`). No raw HTML of a form. */
export interface QuestionView {
  id: string;
  /** The Sand prompt of the turn that asks. */
  turn: string | null;
  kind: "question" | "choice";
  title: string;
  options: string[];
  /** True: a value that is not an option is valid (free text). */
  allowOther: boolean;
  questions: SandQuestion[];
  form: { fields: SandFormField[] } | null;
  createdAt: string;
}

export function questionView(request: SandRequest): QuestionView {
  const asked = request.request;
  return {
    id: request.id,
    turn: request.promptId,
    kind: asked.kind as QuestionView["kind"],
    title: asked.title,
    options: asked.options ?? [],
    allowOther: asked.allowOther === true,
    questions: asked.questions ?? [],
    form: asked.form ? { fields: asked.form.fields } : null,
    createdAt: request.createdAt,
  };
}

