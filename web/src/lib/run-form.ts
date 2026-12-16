// The test form of a run persona (docs/runs.md, "The test form"): a form from the persona's input schema, the body of
// `POST /v1/runs`, and the texts of a run's state. No React here, so that `bun test` checks it.
import { isPlainObject, validateJson, type JsonSchema } from "./json-schema.ts";
import type { RunProblemBody, RunStatus } from "./types.ts";

/** One field of the form: a property of the input object. */
export interface FormField {
  name: string;
  label: string;
  description: string | null;
  required: boolean;
  /**
   * `text` (one line), `textarea` (a long text), `number`, `integer`, `boolean` (a check box), `enum` (a list to select
   * from), `list` (an array of strings or numbers: one value on each line).
   */
  kind: "text" | "textarea" | "number" | "integer" | "boolean" | "enum" | "list";
  /** `enum`: the values, as JSON text (an enum can have numbers). */
  options?: string[];
  /** `list`: the type of each item. */
  itemType?: "string" | "number" | "integer";
  schema: JsonSchema;
}

/** The form of a schema, or why the JSON editor must stand in for it. */
export type FormPlan = { mode: "form"; fields: FormField[] } | { mode: "json"; reason: string };

/** A string longer than this (its `maxLength`) gets a text area. */
const LONG_TEXT = 500;

const single = (schema: JsonSchema): string | null => {
  const type = schema.type;
  if (typeof type === "string") return type;
  // `["string", "null"]`: a form field gives the string; leaving it empty leaves the property out.
  if (Array.isArray(type)) {
    const real = type.filter((entry) => entry !== "null");
    return real.length === 1 && typeof real[0] === "string" ? real[0] : null;
  }
  return null;
};

function field(name: string, schema: JsonSchema, required: boolean): FormField | string {
  const base = { name, label: typeof schema.title === "string" ? schema.title : name, description: typeof schema.description === "string" ? schema.description : null, required, schema };
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.every((value) => ["string", "number", "boolean"].includes(typeof value))) return `"${name}" has an enum of objects`;
    return { ...base, kind: "enum", options: schema.enum.map((value) => JSON.stringify(value)) };
  }
  if (schema.const !== undefined) return `"${name}" is a constant`;
  const type = single(schema);
  switch (type) {
    case "string":
      return { ...base, kind: typeof schema.maxLength === "number" && schema.maxLength <= LONG_TEXT ? "text" : "textarea" };
    case "number":
    case "integer":
    case "boolean":
      return { ...base, kind: type };
    case "array": {
      const items = isPlainObject(schema.items) ? (schema.items as JsonSchema) : null;
      const itemType = items ? single(items) : null;
      if (!items || Array.isArray(items.enum) || (itemType !== "string" && itemType !== "number" && itemType !== "integer")) return `"${name}" is a list of objects or of mixed values`;
      return { ...base, kind: "list", itemType };
    }
    default:
      return `"${name}" is ${type ? `of the type ${type}` : "of more than one type"}`;
  }
}

/**
 * The form of an input schema: an object whose properties are strings, numbers, booleans, enums or lists of strings
 * or numbers. Another shape (a nested object, a list of objects, a schema that is not an object) gets the JSON editor.
 */
export function formPlan(schema: JsonSchema | null): FormPlan {
  if (!schema) return { mode: "json", reason: "The persona has no input schema." };
  if (single(schema) !== "object" || !isPlainObject(schema.properties)) return { mode: "json", reason: "The input is not an object with named fields." };
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const fields: FormField[] = [];
  for (const [name, sub] of Object.entries(schema.properties)) {
    const made = isPlainObject(sub) ? field(name, sub as JsonSchema, required.has(name)) : `"${name}" has no schema`;
    if (typeof made === "string") return { mode: "json", reason: `The form cannot show this input: ${made}.` };
    fields.push(made);
  }
  return { mode: "form", fields };
}

/** The values of the form fields, as the inputs keep them (text; a check box is "true" or ""). */
export type FormValues = Record<string, string>;

/** The start values: the schema's `default`, else empty (a required check box starts as false). */
export function initialValues(fields: FormField[]): FormValues {
  const values: FormValues = {};
  for (const entry of fields) {
    const given = entry.schema.default;
    if (given === undefined) values[entry.name] = "";
    else if (entry.kind === "enum") values[entry.name] = JSON.stringify(given);
    else if (entry.kind === "boolean") values[entry.name] = given === true ? "true" : "";
    else if (entry.kind === "list") values[entry.name] = Array.isArray(given) ? given.map(String).join("\n") : "";
    else values[entry.name] = String(given);
  }
  return values;
}

/**
 * The input object of the form values. An empty optional field is left out. The problems are the form's own
 * (a number that is not a number); the schema check comes after, on the whole input.
 */
export function formInput(fields: FormField[], values: FormValues): { input: Record<string, unknown>; problems: string[] } {
  const input: Record<string, unknown> = {};
  const problems: string[] = [];
  const number = (text: string, integer: boolean, where: string): number | null => {
    const value = Number(text);
    if (text.trim() === "" || !Number.isFinite(value) || (integer && !Number.isInteger(value))) {
      problems.push(`${where}: "${text}" is not ${integer ? "a whole number" : "a number"}`);
      return null;
    }
    return value;
  };
  for (const entry of fields) {
    const text = values[entry.name] ?? "";
    if (entry.kind === "boolean") {
      if (text === "true") input[entry.name] = true;
      else if (entry.required) input[entry.name] = false;
      continue;
    }
    if (text.trim() === "") {
      if (entry.required && entry.kind !== "list") problems.push(`${entry.label}: required`);
      if (entry.required && entry.kind === "list") input[entry.name] = [];
      continue;
    }
    switch (entry.kind) {
      case "text":
      case "textarea":
        input[entry.name] = text;
        break;
      case "number":
      case "integer": {
        const value = number(text, entry.kind === "integer", entry.label);
        if (value !== null) input[entry.name] = value;
        break;
      }
      case "enum":
        input[entry.name] = JSON.parse(text);
        break;
      case "list": {
        const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
        input[entry.name] = entry.itemType === "string" ? lines : lines.map((line) => number(line, entry.itemType === "integer", entry.label));
        break;
      }
    }
  }
  return { input, problems };
}

/** The input of the JSON editor: parsed, or the parse error. */
export function jsonInput(text: string): { input: unknown; problems: string[] } {
  try {
    return { input: JSON.parse(text), problems: [] };
  } catch (cause) {
    return { input: undefined, problems: [`The JSON is not valid: ${cause instanceof Error ? cause.message : String(cause)}`] };
  }
}

/** The problems of an input against the persona's input schema, before the call (the server checks it again). */
export function inputProblems(schema: JsonSchema | null, input: unknown): string[] {
  return schema ? validateJson(schema, input) : [];
}

/** The body of `POST /v1/runs` (docs/runs.md): the agent, the persona and the input; a run for the person (R-7) on request. */
export function runRequest(agent: string, persona: string, input: unknown, forMe: string | null): Record<string, unknown> {
  // A run as my work may ask me: I am at the screen, and the run view shows its questions.
  return { agent, persona, input, ...(forMe ? { identity: { mode: "on-behalf-of", subject: forMe }, questions: { route: "owner" } } : {}), metadata: { source: "web-test-form" } };
}

/** The statuses after which a run does not change. */
export const TERMINAL: readonly RunStatus[] = ["succeeded", "failed", "cancelled", "timed_out"];
export const isTerminal = (status: RunStatus) => TERMINAL.includes(status);

/** The output check of a run: its output (or its partial outputs) against the output schema. */
export function outputCheck(schema: JsonSchema | null, output: unknown): { valid: boolean; problems: string[] } {
  if (!schema) return { valid: true, problems: [] };
  const problems = validateJson(schema, output);
  return { valid: problems.length === 0, problems };
}

/** What to do next after a refusal of the run API, by its code. */
const NEXT_STEP: Record<string, string> = {
  invalid_input: "Correct the fields that the list names, then start the run again.",
  invalid_request:
    "Correct the request. A run for you needs a persona with a repository list (repositories in the registry); clear \"Run as my work\" to run it as the agent.",
  unknown_agent: "The agent or its environment is not in this deployment. Reload the page; ask a maintainer of the agent if it stays.",
  forbidden: "You cannot invoke this agent. Ask a sponsor of the agent for access.",
  model_not_allowed: "Use one of the models that the persona allows.",
  unsupported_feature: "This version of Agent Plane does not take this field.",
  idempotency_conflict: "Start the run again: the form makes a new key.",
  unauthorized: "Sign in again (reload the page).",
  unavailable: "Runs need Sand. Ask the operator of this deployment to set AGENTPLANE_SAND_URL.",
  internal: "Try again. If it stays, give the run ID to the operator of this deployment.",
  not_found: "The run is gone or you cannot read it. Start a new run.",
};

/** A refusal of the run API as the form shows it: what happened, the field problems, and the next step. */
export function problemText(problem: RunProblemBody): { title: string; problems: string[]; next: string | null } {
  return { title: problem.detail || problem.title || `The run API answered ${problem.status}`, problems: problem.errors ?? [], next: NEXT_STEP[problem.code] ?? null };
}

/** The next step for a run error (the run's `error.code`; docs/runs.md, "Errors"). */
export function runErrorNext(code: string, retryable: boolean): string {
  switch (code) {
    case "grant_required":
      return "Grant the origin service in Sand, then start the run again.";
    case "login_required":
      return "Sign in to the tools of the run in Sand (your logins), then start the run again.";
    case "policy_required":
    case "forbidden":
      return "Sand refused the session. Ask the operator of this deployment; the same run will fail again.";
    case "cancelled":
      return "The run was cancelled. Start a new run.";
    case "unanswered":
      return "Nobody answered the agent's question in time. Start the run again, and answer when it asks.";
    default:
      return retryable ? "Start the run again. If it fails again, open the Sand session and read the transcript." : "Read the error and change the input or the persona.";
  }
}

/** A short text for a run status. */
export const STATUS_TEXT: Record<RunStatus, string> = {
  queued: "Queued",
  running: "Running",
  resuming: "Resuming (the agent continues in a new turn)",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
  timed_out: "Timed out",
};
