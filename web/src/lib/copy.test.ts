import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CopyButton } from "../components/copy-button.tsx";
import { copyText } from "./clipboard.ts";
import { codeOfClick, flashCopied, renderMarkdown } from "./markdown-html.ts";

/** A document with just what the textarea fallback uses. */
function fakeDocument(copyResult: boolean | "throw") {
  const log: string[] = [];
  const area = { value: "", style: {} as Record<string, string>, setAttribute() {}, select: () => log.push(`select:${area.value}`) };
  const doc = {
    activeElement: { focus: () => log.push("refocus") },
    body: { appendChild: () => log.push("append"), removeChild: () => log.push("remove") },
    createElement: () => area,
    execCommand: (cmd: string) => {
      log.push(`exec:${cmd}`);
      if (copyResult === "throw") throw new Error("no");
      return copyResult;
    },
  };
  return { doc: doc as unknown as Document, log };
}

describe("copyText", () => {
  test("uses the Clipboard API when it is there", async () => {
    const written: string[] = [];
    const { doc, log } = fakeDocument(true);
    expect(await copyText("a\nb", { clipboard: { writeText: async (t) => void written.push(t) }, document: doc })).toBe(true);
    expect(written).toEqual(["a\nb"]);
    expect(log).toEqual([]);
  });

  test("falls back to a hidden textarea and execCommand without the Clipboard API", async () => {
    const { doc, log } = fakeDocument(true);
    expect(await copyText("x < y", { clipboard: null, document: doc })).toBe(true);
    expect(log).toEqual(["append", "select:x < y", "exec:copy", "remove", "refocus"]);
  });

  test("falls back when the Clipboard API refuses", async () => {
    const { doc, log } = fakeDocument(true);
    const clipboard = { writeText: () => Promise.reject(new Error("NotAllowedError")) };
    expect(await copyText("t", { clipboard, document: doc })).toBe(true);
    expect(log).toContain("exec:copy");
  });

  test("false when nothing can copy; the textarea is removed", async () => {
    for (const result of [false, "throw"] as const) {
      const { doc, log } = fakeDocument(result);
      expect(await copyText("t", { clipboard: null, document: doc })).toBe(false);
      expect(log).toContain("remove");
    }
    expect(await copyText("t", { clipboard: null, document: null })).toBe(false);
  });
});

describe("code blocks of a message", () => {
  const source = [
    "Run this:",
    "",
    "```ts",
    "const a = 1 < 2 && \"b\";",
    "console.log(a);",
    "```",
    "",
    "- and in a list:",
    "",
    "  ```",
    "  <div>&amp;</div>",
    "  ```",
    "",
    "End of the list.",
    "",
    "    indented code",
  ].join("\n");

  test("each block has a copy button that copies the code as written: no language label, no entities", () => {
    const { html, codes } = renderMarkdown(source);
    expect(codes).toEqual(['const a = 1 < 2 && "b";\nconsole.log(a);', "<div>&amp;</div>", "indented code"]);
    expect(html.match(/<button type="button" class="md-copy"/g)?.length).toBe(3);
    for (const index of [0, 1, 2]) expect(html).toContain(`data-copy-code="${index}" aria-label="Copy code"`);
    // The rendered block is escaped; the language is only a class.
    expect(html).toContain('<code class="language-ts">const a = 1 &lt; 2 &amp;&amp; &quot;b&quot;;');
  });

  test("a message without code has no button; inline code has none", () => {
    const { html, codes } = renderMarkdown("Use `npm test` here.");
    expect(codes).toEqual([]);
    expect(html).not.toContain("md-copy");
  });

  test("each parse has its own blocks", () => {
    renderMarkdown("```\none\n```");
    expect(renderMarkdown("```\ntwo\n```").codes).toEqual(["two"]);
  });

  test("a click on a button (or its icon) gives the raw code of its block", () => {
    const { codes } = renderMarkdown(source);
    const button = { getAttribute: (name: string) => (name === "data-copy-code" ? "1" : null) };
    const icon = { closest: (selector: string) => (selector === "button[data-copy-code]" ? button : null) };
    expect(codeOfClick(icon as unknown as EventTarget, codes)).toEqual({ button: button as unknown as Element, code: "<div>&amp;</div>" });
    expect(codeOfClick({ closest: () => null } as unknown as EventTarget, codes)).toBeNull();
    const unknown = { closest: () => ({ getAttribute: () => "9" }) };
    expect(codeOfClick(unknown as unknown as EventTarget, codes)).toBeNull();
    expect(codeOfClick(null, codes)).toBeNull();
  });

  test("the button shows Copied, then Copy code again when the timer ends", () => {
    const attrs = new Map<string, string>([["aria-label", "Copy code"]]);
    const status = { textContent: "" };
    const button = {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
      querySelector: () => status,
    } as unknown as Element;
    const pending: { fn: () => void; ms: number }[] = [];
    const canceled: number[] = [];
    const schedule = (fn: () => void, ms: number) => (pending.push({ fn, ms }), pending.length - 1) as unknown as ReturnType<typeof setTimeout>;
    const cancel = (t: ReturnType<typeof setTimeout>) => void canceled.push(t as unknown as number);

    flashCopied(button, 1500, schedule, cancel);
    expect(attrs.get("data-copied")).toBe("true");
    expect(attrs.get("aria-label")).toBe("Copied");
    expect(status.textContent).toBe("Copied");
    expect(pending[0]?.ms).toBe(1500);

    // A second click restarts the timer.
    flashCopied(button, 1500, schedule, cancel);
    expect(canceled).toEqual([0]);
    pending[1]!.fn();
    expect(attrs.has("data-copied")).toBe(false);
    expect(attrs.get("aria-label")).toBe("Copy code");
    expect(status.textContent).toBe("");
  });
});

describe("CopyButton", () => {
  test("a real button with its label, reachable by keyboard", () => {
    const html = renderToStaticMarkup(createElement(CopyButton, { text: "**raw**", label: "Copy message" }));
    expect(html).toStartWith('<button type="button"');
    expect(html).toContain('aria-label="Copy message"');
    expect(html).not.toContain("tabindex");
    expect(html).toContain("focus-visible:opacity-100");
  });
});

/** The declarations of one rule of index.css, by its exact selector. */
function cssRule(selector: string): string {
  const css = readFileSync(new URL("../index.css", import.meta.url), "utf8");
  const at = css.indexOf(`\n${selector} {`);
  if (at < 0) throw new Error(`no rule ${selector}`);
  const start = css.indexOf("{", at) + 1;
  return css.slice(start, css.indexOf("}", start));
}

// A positioned element (the copy button, sr-only status text) must have a positioned ancestor inside the message
// list. Else the browser places it against the page: it does not scroll with the list, and a message far down the
// list makes the page taller than the window (0.9.2: the app filled only the top of the window).
describe("layout of messages", () => {
  test("the message copy button is the containing block of its sr-only status text", () => {
    const html = renderToStaticMarkup(createElement(CopyButton, { text: "x", label: "Copy message" }));
    expect(html).toContain('class="sr-only"');
    expect(html).toMatch(/^<button[^>]* class="relative /);
  });

  test("a code block is the containing block of its copy button and status text", () => {
    expect(cssRule(".md .md-code")).toContain("position: relative");
    expect(cssRule(".md-copy")).toContain("position: absolute");
    expect(cssRule(".md-copy-status")).toContain("position: absolute");
    const { html } = renderMarkdown("```\nx\n```");
    expect(html).toMatch(/^<div class="md-code"><pre>[\s\S]*<\/pre>\s*<button [^>]*class="md-copy"[\s\S]*<span class="md-copy-status"/);
  });

  test("a long line of code scrolls inside its block, never wider than the bubble", () => {
    const pre = cssRule(".md pre");
    expect(pre).toContain("overflow-x: auto");
    expect(pre).toContain("max-width: 100%");
  });
});
