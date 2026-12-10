// Agent messages are Markdown. marked makes the HTML and DOMPurify removes scripts and other unsafe parts,
// the same method as Sand's web app. Each code block has a copy button (markdown-html.ts).
import { memo, useMemo, type MouseEvent } from "react";
import DOMPurify from "dompurify";
import { COPIED_MS, copyText } from "./clipboard.ts";
import { codeOfClick, flashCopied, renderMarkdown } from "./markdown-html.ts";

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName !== "A") return;
  const href = node.getAttribute("href");
  if (!href) return;
  try {
    const url = new URL(href, location.origin);
    if (url.origin !== location.origin) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
  } catch {
    node.removeAttribute("href");
  }
});

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const { html, codes } = useMemo(() => {
    const out = renderMarkdown(text);
    return { html: DOMPurify.sanitize(out.html), codes: out.codes };
  }, [text]);
  // One listener for the copy buttons of all the code blocks (the HTML is not React's).
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const hit = codeOfClick(e.target, codes);
    if (!hit) return;
    e.preventDefault();
    void copyText(hit.code).then((ok) => ok && flashCopied(hit.button, COPIED_MS));
  };
  return <div className="md" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
});
