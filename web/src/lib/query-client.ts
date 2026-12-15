// One QueryClient for the app (the setup of Footing web): answers stay fresh 30 s, then show at once and load again in
// the background (also when the window gets the focus). The cache is kept in IndexedDB for each person, 24 hours at most.
import { QueryClient } from "@tanstack/react-query";
import { createAsyncStoragePersister } from "@tanstack/query-async-storage-persister";
import { persistQueryClientRestore, persistQueryClientSubscribe, type Persister } from "@tanstack/react-query-persist-client";
import { del, get, set } from "idb-keyval";
import { ApiError } from "./api.ts";
import { peopleIn, shouldPersistQuery } from "./cache.ts";
import { rememberPeople } from "./hooks.ts";
import { cacheBuster, persistKey } from "./query-keys.ts";

export const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function createQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        refetchOnWindowFocus: true,
        // A persisted answer must outlive the persister's maxAge, or it is gone before it is restored.
        gcTime: MAX_AGE_MS,
        // A refusal (4xx) does not get better on a second try.
        retry: (count, error) => !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 1,
      },
    },
  });
  // The names of people: every answer (fetched, restored or written by a mutation) gives its names to `personName`.
  client.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "success") rememberPeople(peopleIn(event.query.state.data));
  });
  return client;
}

/** The IndexedDB store of the cache (idb-keyval: one value for each key). */
const idbStorage = {
  getItem: (key: string) => get<string>(key).then((v) => v ?? null),
  setItem: (key: string, value: string) => set(key, value),
  removeItem: (key: string) => del(key),
};

let persister: Persister | null = null;
let stopPersisting: (() => void) | null = null;

/**
 * Restores the person's cache from IndexedDB (before the first render, so that a page shows its last data at once),
 * then keeps it there. A failure of IndexedDB (a private window) leaves the cache in memory only.
 */
export async function startPersistence(client: QueryClient, user: string, appVersion: string): Promise<void> {
  persister = createAsyncStoragePersister({ storage: idbStorage, key: persistKey(user), throttleTime: 1000 });
  const options = {
    queryClient: client,
    persister,
    maxAge: MAX_AGE_MS,
    buster: cacheBuster(appVersion, user),
    dehydrateOptions: { shouldDehydrateQuery: shouldPersistQuery, shouldDehydrateMutation: () => false },
  };
  try {
    await persistQueryClientRestore(options);
  } catch {
    // The restore removes a stored cache that it cannot read; the app starts with an empty cache.
  }
  for (const query of client.getQueryCache().getAll()) rememberPeople(peopleIn(query.state.data));
  stopPersisting = persistQueryClientSubscribe(options);
}

/** At sign-out: no data of the person stays in memory or in IndexedDB. */
export async function clearPersistedCache(client: QueryClient): Promise<void> {
  stopPersisting?.();
  stopPersisting = null;
  client.clear();
  await Promise.resolve(persister?.removeClient()).catch(() => {});
}
