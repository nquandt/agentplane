/**
 * When a silent token request fails, decide if the page must sign in again with a redirect.
 *
 * Each MSAL failure needs a redirect, except a network failure (the computer just woke up: the next request works)
 * and a sign-in that is already in progress. Before, only a list of known codes caused a redirect, and a failure with
 * another code left the page without a sign-in until the person signed out. A redirect uses the Entra session cookie
 * as a first-party cookie, so it also works when the 24-hour SPA refresh token expired and the browser blocks the
 * hidden iframe.
 */
const NO_REDIRECT_CODES = new Set([
  "no_network_connectivity",
  "post_request_failed",
  "get_request_failed",
  "interaction_in_progress",
  "interaction_in_progress_cancelled",
]);

export function silentFailureNeedsRedirect(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: unknown; errorCode?: unknown };
  if (e.name === "InteractionRequiredAuthError") return true;
  return typeof e.errorCode === "string" && !NO_REDIRECT_CODES.has(e.errorCode);
}

/**
 * Send a request; when the API refuses the token (401), get a new token and send it one more time. When the API
 * refuses the new token too, `signInAgain` runs (a redirect). `send(true)` must use a new token, not the cached one.
 */
export async function sendWithSignIn(send: (newToken: boolean) => Promise<Response>, signInAgain: () => Promise<void>): Promise<Response> {
  const first = await send(false);
  if (first.status !== 401) return first;
  const second = await send(true);
  if (second.status === 401) await signInAgain();
  return second;
}

/** The time a redirect must wait after the last one, so that a redirect that does not help cannot loop. */
export const REDIRECT_GUARD_MS = 60_000;

/** True when no redirect sign-in started in the last REDIRECT_GUARD_MS (lastAt: the stored time, or null). */
export function redirectAllowed(lastAt: string | null, now: number): boolean {
  const last = Number(lastAt);
  return !lastAt || !Number.isFinite(last) || now - last >= REDIRECT_GUARD_MS;
}
