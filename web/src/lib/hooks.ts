import { useSyncExternalStore } from "react";
import { authConfig, currentDevPerson, entraAccountName, onIdentityChange } from "./auth.ts";
import type { Person, Principal } from "./types.ts";

/**
 * Resolves when the tab is visible (at once if it is). A hidden tab sends no polls, so that Agent Plane, Sand and
 * Switchboard can scale to zero while a forgotten tab stays open.
 */
export function whenVisible(signal?: AbortSignal): Promise<void> {
  if (typeof document === "undefined" || !document.hidden || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      if (document.hidden && !signal?.aborted) return;
      document.removeEventListener("visibilitychange", done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    document.addEventListener("visibilitychange", done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** The person who uses this tab. */
export function useIdentity(): { principal: Principal | null; name: string | null; mode: "dev" | "entra" } {
  const version = useSyncExternalStore(subscribeIdentity, identityVersion);
  void version;
  const dev = currentDevPerson();
  if (authConfig().auth === "dev") return { principal: dev?.principal ?? null, name: dev?.name ?? null, mode: "dev" };
  return { principal: mePrincipal, name: entraAccountName(), mode: "entra" };
}
let identityTick = 0;
let mePrincipal: Principal | null = null;
export function setMePrincipal(principal: Principal): void {
  mePrincipal = principal;
  identityTick++;
  for (const l of identityListeners) l();
}
const identityListeners = new Set<() => void>();
function subscribeIdentity(listener: () => void) {
  identityListeners.add(listener);
  const off = onIdentityChange(() => {
    identityTick++;
    listener();
  });
  return () => {
    identityListeners.delete(listener);
    off();
  };
}
function identityVersion() {
  return identityTick;
}

// Names of people. The records can have `name: null`; a name that was seen once is used for the principal.
const names = new Map<Principal, string>();
export function rememberPeople(people: Iterable<Person | { principal: Principal; name: string | null }>): void {
  for (const p of people) if (p.name) names.set(p.principal, p.name);
}
export function personName(person: { principal: Principal; name: string | null } | Principal): string {
  const principal = typeof person === "string" ? person : person.principal;
  const name = typeof person === "string" ? null : person.name;
  if (name) return name;
  const known = names.get(principal);
  if (known) return known;
  const id = principal.replace(/^(user|agent):/, "");
  return principal.startsWith("agent:") ? id : `User ${id.slice(-4)}`;
}
