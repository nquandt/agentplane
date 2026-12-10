import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { COPIED_MS, copyText } from "@/lib/clipboard.ts";
import { cx } from "./ui.tsx";

/**
 * A small icon button that copies `text` (a message's Markdown as written). It shows a check mark and "Copied" for
 * a moment. It shows on hover of the parent `group` and on keyboard focus; always on a touch screen.
 */
export function CopyButton({ text, label, className }: { text: string; label: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  const onClick = async () => {
    if (!(await copyText(text))) return;
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };
  const shown = copied ? "Copied" : label;
  return (
    <button
      type="button"
      onClick={() => void onClick()}
      aria-label={shown}
      title={shown}
      data-copied={copied || undefined}
      data-testid="copy-message"
      className={cx(
        "inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-opacity hover:bg-hover",
        copied ? "text-ok opacity-100" : "text-fg-3 opacity-0 hover:text-fg focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100",
        className,
      )}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      <span className="sr-only" role="status" aria-live="polite">{copied ? "Copied" : ""}</span>
    </button>
  );
}
