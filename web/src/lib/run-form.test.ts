import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RunFields, RunResult } from "../components/run-form.tsx";
import { formInput, formPlan, initialValues, inputProblems, jsonInput, outputCheck, problemText, runErrorNext, runRequest, type FormField } from "./run-form.ts";
import type { RunView } from "./types.ts";

const schemaFile = (path: string) => JSON.parse(readFileSync(new URL(`../../../examples/registry/agents/${path}`, import.meta.url), "utf8"));
const READER_IN = schemaFile("footing/reader/input.schema.json");
const READER_OUT = schemaFile("footing/reader/output.schema.json");

const fieldsOf = (schema: Record<string, unknown>): FormField[] => {
  const plan = formPlan(schema);
  if (plan.mode !== "form") throw new Error(plan.reason);
  return plan.fields;
};

describe("the form of an input schema", () => {
  test("the reader's input: text fields, the required ones marked", () => {
    const fields = fieldsOf(READER_IN);
    expect(fields.map((f) => [f.name, f.kind, f.required])).toEqual([
      ["rulePackId", "text", true],
      ["repoUrl", "text", true],
      ["branch", "text", false],
      ["ref", "text", false],
    ]);
    expect(fields[0]!.description).toBe("The rule pack to grade against.");
  });

  test("each kind of field", () => {
    const fields = fieldsOf({
      type: "object",
      required: ["mode", "count"],
      properties: {
        notes: { type: "string" },
        count: { type: "integer", default: 3 },
        ratio: { type: "number" },
        dryRun: { type: "boolean", default: true },
        mode: { enum: ["fast", "full", 2] },
        tags: { type: "array", items: { type: "string" } },
        sizes: { type: "array", items: { type: "integer" } },
        maybe: { type: ["string", "null"], maxLength: 20 },
      },
    });
    expect(fields.map((f) => [f.name, f.kind])).toEqual([
      ["notes", "textarea"],
      ["count", "integer"],
      ["ratio", "number"],
      ["dryRun", "boolean"],
      ["mode", "enum"],
      ["tags", "list"],
      ["sizes", "list"],
      ["maybe", "text"],
    ]);
    expect(fields[4]!.options).toEqual(['"fast"', '"full"', "2"]);
    expect(initialValues(fields)).toEqual({ notes: "", count: "3", ratio: "", dryRun: "true", mode: "", tags: "", sizes: "", maybe: "" });
  });

  test("shapes that the form cannot show get the JSON editor, with the reason", () => {
    expect(formPlan(null)).toEqual({ mode: "json", reason: "The persona has no input schema." });
    expect(formPlan({ type: "array", items: { type: "string" } }).mode).toBe("json");
    const nested = formPlan({ type: "object", properties: { where: { type: "object", properties: {} } } });
    expect(nested).toEqual({ mode: "json", reason: 'The form cannot show this input: "where" is of the type object.' });
    expect(formPlan({ type: "object", properties: { files: { type: "array", items: { type: "object" } } } }).mode).toBe("json");
    expect(formPlan({ type: "object", properties: { both: { type: ["string", "number"] } } }).mode).toBe("json");
  });
});

describe("the input of the form", () => {
  const fields = fieldsOf({
    type: "object",
    required: ["name", "flag", "list"],
    properties: {
      name: { type: "string", maxLength: 50 },
      count: { type: "integer" },
      flag: { type: "boolean" },
      other: { type: "boolean" },
      mode: { enum: ["a", 1] },
      list: { type: "array", items: { type: "number" } },
      skip: { type: "string", maxLength: 10 },
    },
  });

  test("typed values; an empty optional field is left out; a required check box is false", () => {
    const made = formInput(fields, { name: "x", count: "4", flag: "", other: "", mode: "1", list: "1.5\n\n2", skip: "" });
    expect(made).toEqual({ input: { name: "x", count: 4, flag: false, mode: 1, list: [1.5, 2] }, problems: [] });
  });

  test("the form's own problems", () => {
    const made = formInput(fields, { name: "", count: "4.5", flag: "true", list: "a" });
    expect(made.problems).toEqual(["name: required", 'count: "4.5" is not a whole number', 'list: "a" is not a number']);
  });

  test("the schema check of the whole input, and the JSON editor", () => {
    expect(inputProblems(READER_IN, { rulePackId: "b", repoUrl: "short" })).toEqual(["/repoUrl: shorter than 8 characters"]);
    expect(jsonInput('{"a": 1}')).toEqual({ input: { a: 1 }, problems: [] });
    expect(jsonInput("{a}").problems[0]).toStartWith("The JSON is not valid: ");
  });

  test("the body of POST /v1/runs", () => {
    expect(runRequest("footing", "reader", { a: 1 }, null)).toEqual({ agent: "footing", persona: "reader", input: { a: 1 }, metadata: { source: "web-test-form" } });
    expect(runRequest("footing", "author", {}, "4a1b")).toMatchObject({ identity: { mode: "on-behalf-of", subject: "4a1b" }, questions: { route: "owner" } });
  });
});

describe("the state of a run", () => {
  const output = { commit: "abc1234", results: [{ ruleId: "readme", verdict: "pass", evidence: "README.md" }], summary: "1 of 1." };
  const base: RunView = {
    id: "run_1",
    agent: "footing",
    persona: "reader",
    status: "running",
    identity: { mode: "service" },
    input: {},
    createdAt: "2026-12-13T10:00:00Z",
    startedAt: "2026-12-13T10:00:01Z",
    finishedAt: null,
    deadlineAt: "2026-12-13T10:10:00Z",
    resumes: 0,
    outputs: {},
    missing: ["commit"],
    invalid: [],
    result: null,
    error: null,
    session: { id: "ses-1", url: null },
  };
  const html = (run: RunView) => renderToStaticMarkup(createElement(RunResult, { run, outputSchema: READER_OUT }));

  test("the output is checked against the output schema", () => {
    expect(outputCheck(READER_OUT, output)).toEqual({ valid: true, problems: [] });
    expect(outputCheck(READER_OUT, { ...output, commit: "abc" }).problems).toEqual(["/commit: shorter than 7 characters"]);
    const page = html({ ...base, status: "succeeded", result: { output }, session: { id: "ses-1", url: "https://sand.example.com/s/ses-1" } });
    expect(page).toContain("Succeeded");
    expect(page).toContain("The output matches the output schema.");
    expect(page).toContain('href="https://sand.example.com/s/ses-1"');
    const bad = html({ ...base, status: "succeeded", result: { output: { commit: "x" } } });
    expect(bad).toContain("The output does not match the output schema:");
    expect(bad).toContain("/commit: shorter than 7 characters");
  });

  test("a running run: partial outputs, the session ID with no link", () => {
    const page = html({ ...base, outputs: { summary: "half" } });
    expect(page).toContain("Running");
    expect(page).toContain("Outputs so far (missing: commit)");
    expect(page).toContain("Sand session <span class=\"font-mono\">ses-1</span> (this deployment has no link to Sand&#x27;s web app)");
  });

  test("a failed run: the error with a next step; usage when the server gives it", () => {
    const page = html({ ...base, status: "failed", error: { code: "login_required", message: "no GitHub login", retryable: true }, usage: { input: 10, output: 5 } });
    expect(page).toContain("login_required");
    expect(page).toContain(runErrorNext("login_required", true));
    expect(page).toContain("Usage: input 10, output 5");
    expect(html(base)).not.toContain("Usage:");
  });

  test("a refusal of the run API names the next step", () => {
    const text = problemText({ status: 400, code: "invalid_input", detail: "the input does not match", errors: ['/: missing "repoUrl"'] });
    expect(text).toEqual({ title: "the input does not match", problems: ['/: missing "repoUrl"'], next: "Correct the fields that the list names, then start the run again." });
    expect(problemText({ status: 418, code: "teapot" }).next).toBeNull();
  });

  test("the fields render with required marks and descriptions", () => {
    const page = renderToStaticMarkup(createElement(RunFields, { fields: fieldsOf(READER_IN), values: {}, onChange: () => {} }));
    expect(page.match(/title="Required"/g)?.length).toBe(2);
    expect(page).toContain("(optional)");
    expect(page).toContain("The https URL of the repository.");
  });
});
