// Agent messages are Markdown. marked makes the HTML and DOMPurify removes scripts and other unsafe parts,
// the same method as Sand's web app.
import { memo, useMemo } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";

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
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true, async: false })), [text]);
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
});
