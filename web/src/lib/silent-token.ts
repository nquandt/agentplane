/**
 * When a silent token request fails, decide if the page must sign in again with a redirect.
 *
 * MSAL gives InteractionRequiredAuthError when Entra needs the person. It gives a BrowserAuthError when its hidden
 * iframe cannot finish: for example after the 24-hour SPA refresh token expires and the browser blocks third-party
 * cookies (`timed_out`, `monitor_window_timeout`). A redirect fixes both cases, because it uses the Entra session
 * cookie as a first-party cookie.
 */
const REDIRECT_CODES = new Set([
  "timed_out",
  "monitor_window_timeout",
  "block_iframe_reload",
  "no_tokens_found",
  "login_required",
  "interaction_required",
  "consent_required",
]);

export function silentFailureNeedsRedirect(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: unknown; errorCode?: unknown };
  if (e.name === "InteractionRequiredAuthError") return true;
  return typeof e.errorCode === "string" && REDIRECT_CODES.has(e.errorCode);
}

/** The time a redirect must wait after the last one, so that a redirect that does not help cannot loop. */
export const REDIRECT_GUARD_MS = 60_000;

/** True when no redirect sign-in started in the last REDIRECT_GUARD_MS (lastAt: the stored time, or null). */
export function redirectAllowed(lastAt: string | null, now: number): boolean {
  const last = Number(lastAt);
  return !lastAt || !Number.isFinite(last) || now - last >= REDIRECT_GUARD_MS;
}
