import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QuestionCard } from "../components/question-card.tsx";
import { answerBody, answerParts, initialState, missingPart } from "./questions.ts";
import type { Question } from "./types.ts";

const base: Question = { id: "q1", turn: "p1", kind: "choice", title: "Which bench?", options: [], allowOther: false, questions: [], form: null, createdAt: "2026-12-13T10:00:00.000Z" };

describe("the answer form of a question", () => {
  test("a choice with options: one part, one value", () => {
    const question = { ...base, options: ["north", "south"] };
    const parts = answerParts(question);
    expect(parts).toEqual([{ key: "0", label: "Which bench?", options: [{ value: "north", label: "north" }, { value: "south", label: "south" }], multi: false, free: false, multiline: false, required: true, defaults: [] }]);
    const state = initialState(parts);
    expect(missingPart(parts, state)?.key).toBe("0");
    state["0"] = { chosen: ["south"], other: "" };
    expect(missingPart(parts, state)).toBeNull();
    expect(answerBody(question, parts, state, "r1")).toEqual({ clientRequestId: "r1", values: [["south"]] });
  });

  test("a free question: a text box; the text is the value", () => {
    const parts = answerParts({ ...base, kind: "question", title: "What name?" });
    expect(parts[0]).toMatchObject({ free: true, multiline: true, options: [] });
    expect(answerBody(base, parts, { "0": { chosen: [], other: " Kim " } }, "r1")).toEqual({ clientRequestId: "r1", values: [["Kim"]] });
  });

  test("several questions: one value list each, the defaults first, Other with allowOther", () => {
    const question: Question = {
      ...base,
      kind: "question",
      allowOther: true,
      questions: [
        { id: "a", header: "Bench", text: "Which?", options: ["north", "south"], multiSelect: false, defaults: ["north"] },
        { id: "b", text: "Which days?", options: ["mon", "tue"], multiSelect: true, optional: true },
      ],
    };
    const parts = answerParts(question);
    expect(parts.map((part) => [part.label, part.multi, part.free, part.required])).toEqual([
      ["Bench: Which?", false, true, true],
      ["Which days?", true, true, false],
    ]);
    const state = initialState(parts);
    expect(state["0"]).toEqual({ chosen: ["north"], other: "" });
    state["1"] = { chosen: ["mon", "tue"], other: "wed" };
    expect(answerBody(question, parts, state, "r1")).toEqual({ clientRequestId: "r1", values: [["north"], ["mon", "tue", "wed"]] });
  });

  test("a form: fields by name; an empty optional field is left out", () => {
    const question: Question = {
      ...base,
      kind: "question",
      form: {
        fields: [
          { name: "bench", label: "Bench", kind: "choice", multi: false, required: true, options: [{ value: "n", label: "North" }], other: false, multiline: false, defaults: [] },
          { name: "envs", label: "Envs", kind: "choice", multi: true, required: false, options: [{ value: "dev", label: "Dev" }], other: true, multiline: false, defaults: ["dev"] },
          { name: "note", label: "Note", kind: "text", multi: false, required: false, other: false, multiline: true, defaults: [] },
        ],
      },
    };
    const parts = answerParts(question);
    const state = initialState(parts);
    expect(missingPart(parts, state)?.key).toBe("bench");
    state.bench = { chosen: ["n"], other: "" };
    expect(answerBody(question, parts, state, "r1")).toEqual({ clientRequestId: "r1", fields: { bench: "n", envs: ["dev"] } });
  });
});

describe("the question card", () => {
  const render = (canAnswer: boolean, parked = false) =>
    renderToStaticMarkup(
      // The card answers with a mutation of the query cache: it needs a QueryClient.
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(QuestionCard, { conversationId: "c1", question: { ...base, options: ["north", "south"] }, agentId: "lab", agentDisplay: "Lab", canAnswer, parked }),
      ),
    );

  test("shows the question, the options and the send button", () => {
    const html = render(true);
    expect(html).toContain("Lab asks");
    expect(html).toContain("Which bench?");
    expect(html).toContain('type="radio"');
    expect(html).toContain("north");
    expect(html).toContain("Send answer");
  });

  test("a parked agent: the answer starts it again", () => {
    expect(render(true, true)).toContain("Your answer starts it again.");
  });

  test("a reader who cannot write sees no send button", () => {
    const html = render(false);
    expect(html).not.toContain("Send answer");
    expect(html).toContain("Only a person who can write in this conversation can answer.");
  });
});
