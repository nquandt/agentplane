// The HTML of a Markdown message (before DOMPurify), with a copy button on each code block. The code of each block
// is kept as written (`codes`), thus the button copies the raw code: no HTML entities, no language label.
import { Marked, Renderer, type Tokens } from "marked";

// The Lucide "copy" and "check" icons, as in lucide-react (the icon set of the app).
const SVG = 'xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const COPY_ICON = `<svg class="copy-icon" ${SVG}><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg>`;
const CHECK_ICON = `<svg class="check-icon" ${SVG}><path d="M20 6 9 17l-5-5"></path></svg>`;

export const COPY_CODE_LABEL = "Copy code";
export const COPIED_LABEL = "Copied";

/** The blocks of the parse that runs (marked parses synchronously). */
let collecting: string[] = [];

const marked = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    code(this: Renderer, token: Tokens.Code) {
      const index = collecting.length;
      collecting.push(token.text);
      const block = Renderer.prototype.code.call(this, token);
      return (
        `<div class="md-code">${block}` +
        `<button type="button" class="md-copy" data-copy-code="${index}" aria-label="${COPY_CODE_LABEL}" title="${COPY_CODE_LABEL}">` +
        `${COPY_ICON}${CHECK_ICON}<span class="md-copy-status" role="status" aria-live="polite"></span></button></div>`
      );
    },
  },
});

export function renderMarkdown(text: string): { html: string; codes: string[] } {
  collecting = [];
  try {
    const html = marked.parse(text, { async: false });
    return { html, codes: collecting };
  } finally {
    collecting = [];
  }
}

/** The copy button of a code block that a click hit, and the code of the block. Null for a click elsewhere. */
export function codeOfClick(target: EventTarget | null, codes: readonly string[]): { button: Element; code: string } | null {
  const el = target as Element | null;
  const button = typeof el?.closest === "function" ? el.closest("button[data-copy-code]") : null;
  if (!button) return null;
  const code = codes[Number(button.getAttribute("data-copy-code"))];
  return typeof code === "string" ? { button, code } : null;
}

type Timer = ReturnType<typeof setTimeout>;
const timers = new WeakMap<Element, Timer>();

/** Shows the check mark and "Copied" on a code block's button for `ms`, then the copy icon again. */
export function flashCopied(button: Element, ms: number, schedule: (fn: () => void, ms: number) => Timer = setTimeout, cancel: (t: Timer) => void = clearTimeout): void {
  const status = button.querySelector(".md-copy-status");
  const set = (copied: boolean) => {
    if (copied) button.setAttribute("data-copied", "true");
    else button.removeAttribute("data-copied");
    button.setAttribute("aria-label", copied ? COPIED_LABEL : COPY_CODE_LABEL);
    button.setAttribute("title", copied ? COPIED_LABEL : COPY_CODE_LABEL);
    if (status) status.textContent = copied ? COPIED_LABEL : "";
  };
  const before = timers.get(button);
  if (before !== undefined) cancel(before);
  set(true);
  timers.set(
    button,
    schedule(() => {
      timers.delete(button);
      set(false);
    }, ms),
  );
}
