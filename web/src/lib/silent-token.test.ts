import { describe, expect, test } from "bun:test";
import { REDIRECT_GUARD_MS, redirectAllowed, silentFailureNeedsRedirect } from "./silent-token.ts";

describe("silentFailureNeedsRedirect", () => {
  test("an iframe time-out (expired refresh token, blocked third-party cookies) needs a redirect", () => {
    expect(silentFailureNeedsRedirect({ name: "BrowserAuthError", errorCode: "timed_out" })).toBe(true);
    expect(silentFailureNeedsRedirect({ name: "BrowserAuthError", errorCode: "monitor_window_timeout" })).toBe(true);
  });
  test("InteractionRequiredAuthError needs a redirect", () => {
    expect(silentFailureNeedsRedirect({ name: "InteractionRequiredAuthError", errorCode: "invalid_grant" })).toBe(true);
  });
  test("a network failure or another error does not", () => {
    expect(silentFailureNeedsRedirect({ name: "BrowserAuthError", errorCode: "no_network_connectivity" })).toBe(false);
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
