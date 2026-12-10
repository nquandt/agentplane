// Copy text to the clipboard: the Clipboard API, and a hidden textarea with execCommand("copy") where the API is not
// there (an http address that is not localhost, an old browser) or refuses.

/** How long a copy button shows its check mark and "Copied". */
export const COPIED_MS = 1500;

interface ClipboardEnv {
  clipboard?: { writeText(text: string): Promise<void> } | null;
  document?: Document | null;
}

function env(): ClipboardEnv {
  return {
    clipboard: typeof navigator !== "undefined" ? (navigator.clipboard ?? null) : null,
    document: typeof document !== "undefined" ? document : null,
  };
}

/** Copies `text`. True when it is on the clipboard. `deps` is for the tests. */
export async function copyText(text: string, deps: ClipboardEnv = env()): Promise<boolean> {
  if (deps.clipboard?.writeText) {
    try {
      await deps.clipboard.writeText(text);
      return true;
    } catch {
      // No permission, or the document has no focus: try the old way.
    }
  }
  return fallbackCopy(text, deps.document ?? null);
}

function fallbackCopy(text: string, doc: Document | null): boolean {
  if (!doc?.body) return false;
  const area = doc.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.setAttribute("aria-hidden", "true");
  area.style.position = "fixed";
  area.style.top = "0";
  area.style.left = "-9999px";
  area.style.opacity = "0";
  const active = doc.activeElement as HTMLElement | null;
  doc.body.appendChild(area);
  try {
    area.select();
    return doc.execCommand("copy");
  } catch {
    return false;
  } finally {
    doc.body.removeChild(area);
    active?.focus?.();
  }
}
