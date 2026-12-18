// The sign-in. On start the app reads `/config.json` (docs/api.md):
// - auth "entra": MSAL redirect sign-in (authorization code flow with PKCE). Each API call gets a bearer token.
// - auth "dev": no sign-in. The person is one of `devPeople`, chosen in the app. The choice is kept per browser tab
//   (sessionStorage), so that two tabs can be two people in one group chat.
// MSAL loads only for Entra: the dev sign-in does not download it.
import type { AccountInfo, IPublicClientApplication } from "@azure/msal-browser";
import { redirectAllowed, silentFailureNeedsRedirect } from "./silent-token.ts";
import type { AppConfig, DevPerson } from "./types.ts";

const DEV_KEY = "agentplane.devPerson";
const REDIRECT_KEY = "agentplane.auth.redirectAt";

let config: AppConfig = { auth: "dev", devPeople: [] };
let msal: IPublicClientApplication | null = null;
let account: AccountInfo | null = null;
let devPerson: DevPerson | null = null;
const listeners = new Set<() => void>();

export function authConfig(): AppConfig {
  return config;
}

/** Reads `/config.json` and completes the sign-in. For Entra without an account it goes to the sign-in page. */
export async function prepareSignIn(): Promise<void> {
  const answer = await fetch("/config.json", { headers: { accept: "application/json" } });
  if (!answer.ok) throw new Error(`/config.json answered ${answer.status}`);
  config = (await answer.json()) as AppConfig;

  if (config.auth === "dev") {
    const people = config.devPeople ?? [];
    const saved = sessionStorage.getItem(DEV_KEY);
    devPerson = people.find((p) => p.principal === saved) ?? people[0] ?? null;
    if (!devPerson) throw new Error("dev sign-in: /config.json has no devPeople");
    return;
  }

  if (!config.tenantId || !config.clientId || !config.scope) throw new Error("/config.json: Entra sign-in needs tenantId, clientId and scope");
  const { createStandardPublicClientApplication } = await import("@azure/msal-browser");
  msal = await createStandardPublicClientApplication({
    auth: {
      clientId: config.clientId,
      authority: `https://login.microsoftonline.com/${config.tenantId}`,
      redirectUri: `${location.origin}/`,
      postLogoutRedirectUri: `${location.origin}/`,
    },
    cache: { cacheLocation: "localStorage" },
  });
  const result = await msal.handleRedirectPromise();
  account = result?.account ?? msal.getActiveAccount() ?? msal.getAllAccounts()[0] ?? null;
  if (!account) {
    await msal.loginRedirect({ scopes: [config.scope] });
    await new Promise<never>(() => {}); // The page goes away.
  }
  msal.setActiveAccount(account);
}

/** The headers that sign in an API call. `newToken`: get a new access token, not the cached one (after a 401). */
export async function authHeaders(newToken = false): Promise<Record<string, string>> {
  if (config.auth === "dev") {
    if (!devPerson) return {};
    return {
      "x-agentplane-principal": devPerson.principal,
      // A header value must be ISO-8859-1: a name with other letters is sent URL-encoded.
      "x-agentplane-name": /^[\x20-\x7e]*$/.test(devPerson.name) ? devPerson.name : encodeURIComponent(devPerson.name),
      "x-agentplane-groups": devPerson.groups.join(","),
      "x-agentplane-roles": devPerson.roles.join(","),
    };
  }
  if (!msal || !account || !config.scope) return {};
  try {
    const result = await msal.acquireTokenSilent({ scopes: [config.scope], account, forceRefresh: newToken });
    return { authorization: `Bearer ${result.accessToken}` };
  } catch (error) {
    // An expired session or a hidden iframe that timed out: sign in again with a redirect, once a minute at most.
    if (silentFailureNeedsRedirect(error)) await signInAgain();
    throw error;
  }
}

/** Sign in again with a redirect (the API refused a new token, or MSAL cannot get one), once a minute at most. */
export async function signInAgain(): Promise<void> {
  if (!msal || !account || !config.scope) return;
  if (!redirectAllowed(sessionStorage.getItem(REDIRECT_KEY), Date.now())) return;
  sessionStorage.setItem(REDIRECT_KEY, String(Date.now()));
  await msal.acquireTokenRedirect({ scopes: [config.scope], account });
  await new Promise<never>(() => {}); // The page goes away.
}

export function currentDevPerson(): DevPerson | null {
  return devPerson;
}

/** Whose cache this is (query-client.ts): the dev person, or the Entra account's object ID. */
export function cacheUser(): string | null {
  if (config.auth === "dev") return devPerson?.principal ?? null;
  return account?.localAccountId ? `user:${account.localAccountId}` : null;
}

export function entraAccountName(): string | null {
  return account?.name ?? account?.username ?? null;
}

export function switchDevPerson(principal: string): void {
  const next = config.devPeople?.find((p) => p.principal === principal);
  if (!next) return;
  devPerson = next;
  sessionStorage.setItem(DEV_KEY, principal);
  for (const listener of listeners) listener();
}

export function onIdentityChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Signs out of Entra. `before` runs first: the app clears its cache there (memory and IndexedDB). */
export async function signOut(before?: () => Promise<void>): Promise<void> {
  if (!msal || !account) return;
  await before?.().catch(() => {});
  await msal.logoutRedirect({ account });
}
