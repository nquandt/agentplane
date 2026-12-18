import { describe, expect, test } from "bun:test";
import { REDIRECT_GUARD_MS, redirectAllowed, sendWithSignIn, silentFailureNeedsRedirect } from "./silent-token.ts";

describe("silentFailureNeedsRedirect", () => {
  test("an iframe time-out (expired refresh token, blocked third-party cookies) needs a redirect", () => {
    expect(silentFailureNeedsRedirect({ name: "BrowserAuthError", errorCode: "timed_out" })).toBe(true);
    expect(silentFailureNeedsRedirect({ name: "BrowserAuthError", errorCode: "monitor_window_timeout" })).toBe(true);
  });
  test("InteractionRequiredAuthError needs a redirect", () => {
    expect(silentFailureNeedsRedirect({ name: "InteractionRequiredAuthError", errorCode: "invalid_grant" })).toBe(true);
  });
  test("an MSAL failure with a code that is not on a list needs a redirect", () => {
    expect(silentFailureNeedsRedirect({ name: "BrowserAuthError", errorCode: "iframe_closed_prematurely" })).toBe(true);
    expect(silentFailureNeedsRedirect({ name: "ServerError", errorCode: "invalid_grant" })).toBe(true);
    expect(silentFailureNeedsRedirect({ name: "ClientAuthError", errorCode: "token_refresh_required" })).toBe(true);
  });
  test("a network failure, a sign-in in progress or an error that is not of MSAL does not", () => {
    expect(silentFailureNeedsRedirect({ name: "BrowserAuthError", errorCode: "no_network_connectivity" })).toBe(false);
    expect(silentFailureNeedsRedirect({ name: "BrowserAuthError", errorCode: "post_request_failed" })).toBe(false);
    expect(silentFailureNeedsRedirect({ name: "BrowserAuthError", errorCode: "interaction_in_progress" })).toBe(false);
    expect(silentFailureNeedsRedirect(new TypeError("Failed to fetch"))).toBe(false);
    expect(silentFailureNeedsRedirect(null)).toBe(false);
  });
});

describe("redirectAllowed", () => {
  test("allowed with no earlier redirect, or a bad stored value", () => {
    expect(redirectAllowed(null, 1_000)).toBe(true);
    expect(redirectAllowed("x", 1_000)).toBe(true);
  });
  test("refused inside the guard time, allowed after it", () => {
    expect(redirectAllowed("1000", 1_000 + REDIRECT_GUARD_MS - 1)).toBe(false);
    expect(redirectAllowed("1000", 1_000 + REDIRECT_GUARD_MS)).toBe(true);
  });
});

describe("sendWithSignIn", () => {
  const run = async (statuses: number[]) => {
    const sent: boolean[] = [];
    let signIns = 0;
    const answer = await sendWithSignIn(async (newToken) => {
      sent.push(newToken);
      return new Response(null, { status: statuses[sent.length - 1] });
    }, async () => { signIns++; });
    return { status: answer.status, sent, signIns };
  };
  test("an accepted token is sent once", async () => {
    expect(await run([200])).toEqual({ status: 200, sent: [false], signIns: 0 });
  });
  test("a refused token is replaced by a new one, with no redirect when the API accepts it", async () => {
    expect(await run([401, 200])).toEqual({ status: 200, sent: [false, true], signIns: 0 });
  });
  test("when the API refuses the new token too, the page signs in again", async () => {
    expect(await run([401, 401])).toEqual({ status: 401, sent: [false, true], signIns: 1 });
  });
  test("a 403 is not a sign-in problem", async () => {
    expect(await run([403])).toEqual({ status: 403, sent: [false], signIns: 0 });
  });
});
