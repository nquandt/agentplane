import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { SendHorizontal } from "lucide-react";
import { cx } from "./ui.tsx";

/** The compose box: Enter sends, Shift+Enter makes a new line. */
export function Composer({
  placeholder,
  disabled,
  onSend,
  before,
  canSend = true,
  onKeyDownExtra,
  value: controlled,
  onChange,
  textareaRef,
  hint,
}: {
  placeholder: string;
  disabled?: boolean;
  onSend: (text: string) => void;
  /** Content above the text, in the box (for example an @mention chip and a subject). */
  before?: ReactNode;
  canSend?: boolean;
  /** Return true to stop the default key handling (for example while a picker is open). */
  onKeyDownExtra?: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  value?: string;
  onChange?: (value: string) => void;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  /** A line under the box, before the keys (for example "Mention @Agent to ask it"). */
  hint?: ReactNode;
}) {
  const [own, setOwn] = useState("");
  const text = controlled ?? own;
  const setText = onChange ?? setOwn;
  const localRef = useRef<HTMLTextAreaElement>(null);
  const ref = textareaRef ?? localRef;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text, ref]);

  const submit = () => {
    const value = text.trim();
    if (!value || disabled || !canSend) return;
    onSend(value);
    setText("");
  };

  return (
    <div className="shrink-0 px-3 pb-3 pt-1 md:px-6 md:pb-4">
      <div className="mx-auto max-w-4xl">
        <div className="rounded-lg bg-surface shadow-card ring-1 ring-line focus-within:ring-line-strong">
          {before}
          <div className="flex items-end gap-2 border-b-2 border-transparent px-3 py-2 focus-within:border-accent rounded-b-lg">
            <textarea
              ref={ref}
              rows={1}
              value={text}
              disabled={disabled}
              placeholder={placeholder}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (onKeyDownExtra?.(e)) return;
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }}
              className="scroll-thin max-h-[200px] min-h-[24px] flex-1 resize-none bg-transparent py-1 text-[14px] leading-6 text-fg placeholder:text-fg-3 focus:outline-none"
              data-testid="composer"
            />
            <button
              onClick={submit}
              disabled={disabled || !text.trim() || !canSend}
              aria-label="Send"
              title="Send (Enter)"
              className={cx(
                "mb-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-md transition-colors",
                text.trim() && canSend ? "text-accent hover:bg-accent-soft" : "text-fg-3",
              )}
            >
              <SendHorizontal className="size-[18px]" />
            </button>
          </div>
        </div>
        {hint && <div className="mt-1 px-1 text-[11px] text-fg-2" data-testid="composer-hint">{hint}</div>}
        <div className="mt-1 hidden px-1 text-[11px] text-fg-3 md:block">Enter to send, Shift+Enter for a new line</div>
      </div>
    </div>
  );
}
