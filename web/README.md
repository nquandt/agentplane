# Agent Plane web app

A chat app to test agents before the Teams connector exists. It uses the chat semantics of Microsoft Teams:
chats, group chats, and rooms (teams) with threads. It is not a Teams replacement.

The contract with the server is [docs/api.md](../docs/api.md). The app uses only the paths in that page.

![A group chat with two people and an agent](docs/group-chat.png)

## What it has

- **Chat**: your chats with an agent. Add people to make a group chat. A chat is private.
- **Rooms**: one room for each team that has an agent you can invoke. The "General" channel shows the threads.
  To start a thread, @mention an agent of the room. Every person who can invoke the agent can read a thread.
- **Agents**: the directory of all agents. Each agent shows "Can invoke" or "No access", with the reason. An agent's
  page (`/agents/<id>`) shows its sponsors, maintainers and invokers, its personas and their instructions, its grants
  and gateway tool patterns, and its environments; start a chat there, with a persona.
- **Test a run**: on an agent's page, a form for each run persona, made from its input schema (JSON editor for other
  shapes, and on request). It starts a real run with `POST /v1/runs`, shows the state until the end, checks the output
  against the output schema, and shows the error with a next step, the usage and the Sand session. A running run can
  be cancelled. docs/runs.md, "The test form".
- A "working" indicator while the agent works on a turn, and Markdown in the agent messages.
- Copy buttons: each message copies its Markdown as written; each code block copies its code (no language label).
- Light and dark theme (from the system setting). The layout also works on a phone.

## Data and cache

The app reads the API with TanStack Query, as Footing web does: one QueryClient, a key for each resource
(`src/lib/query-keys.ts`). An answer stays fresh 30 seconds; after that the page shows it at once and loads it again in
the background, also when the window gets the focus. The route loaders call `ensureQueryData`, and a link loads its
page's data when it gets the pointer or the focus, so a page that was open before shows without a load. The long poll of
a conversation and of a test run writes each page into the cache. The rooms and agents pages are their own chunks; a
"Loading…" shows only when a page takes longer than 300 ms.

The cache is kept in IndexedDB, for each person: at most 24 hours, thrown away with a new version of Agent Plane or
another person, and cleared at sign-out. Only successful answers of the API's resources are kept, never a search of
people, and never an answer with a token or a secret in it (`shouldPersistQuery` in `src/lib/cache.ts`).

## Run it with the mock server

The mock server is an in-memory copy of the API in `docs/api.md`. It has dev sign-in, the agents of
`examples/registry`, 4 dev people (`scripts/dev-people.json`) and some chats and threads. An agent answers about
1.5 seconds after each message. A message with the word "fail" makes the turn fail.

```bash
cd web
bun install
bun run mock        # terminal 1: the API on http://127.0.0.1:8080
bun run dev         # terminal 2: the app on http://localhost:5190
```

Vite sends `/v1` and `/config.json` to `http://127.0.0.1:8080`. To use a different address, set `AGENTPLANE_API`.

You can also build the app and let the mock serve it: `bun run build`, then `bun run mock`, then open
`http://127.0.0.1:8080`.

## Run it with the real server

```bash
# In the repository root: the server with dev sign-in and the fake Sand
AGENTPLANE_DEV_AUTH=1 AGENTPLANE_FAKE_SAND=1 AGENTPLANE_REGISTRY=examples/registry \
AGENTPLANE_DEV_PEOPLE=web/scripts/dev-people.json bun src/main.ts serve

# In web/
bun run dev
```

The real server serves `web/dist` after `bun run build`. Then you do not need `bun run dev`.

## Sign-in

On start, the app reads `/config.json`.

- `auth: "dev"`: no sign-in. Use "Signed in as" (top right) to select a person from `devPeople`. The app sends
  the headers `x-agentplane-principal`, `x-agentplane-name`, `x-agentplane-groups` and `x-agentplane-roles`.
  Each browser tab keeps its own person (sessionStorage). Thus two tabs can be two people in one group chat.
- `auth: "entra"`: the app signs in with Microsoft Entra (MSAL, redirect with PKCE) and gets a token for `scope`.
  Each API call sends the token as a bearer token. The app registration must have the address of the app as a
  SPA redirect address.

## Commands

| Command | What it does |
| --- | --- |
| `bun run dev` | The Vite dev server, with a proxy to the API. |
| `bun run build` | Type check, then build the app to `web/dist` (base `/`). |
| `bun run typecheck` | Type check only. |
| `bun test` | The tests of `src/` (the query keys, the cache merge and the persistence filter, the copy helper, the code blocks of a message, and the run test form: the form of a schema, the JSON fallback, the request body, the output check, the run's state). |
| `bun run mock` | The mock server. `PORT` changes the port (default 8080). `MOCK_REPLY_MS` changes the answer time (also of a run). `MOCK_SAND_WEB_URL` gives runs a Sand link. A run input with the word "fail" fails. |
| `bun run e2e` | A Playwright test of the run test form against a running server (mock or real, with a build). `BASE_URL` changes the address. CI runs it against the mock server in Chromium. |
| `bun run shots` | Screenshots with Playwright into `web/shots`. Start the mock server with a build first. `BASE_URL` changes the address. |

## Files

| Path | What it is |
| --- | --- |
| `src/lib/types.ts` | The records of `docs/api.md`. |
| `src/lib/api.ts` | The API client. |
| `src/lib/query-keys.ts` | The query keys of the TanStack Query cache, one builder for each resource; the IndexedDB key and buster. |
| `src/lib/queries.ts` | Each fetch as a query (`queryOptions`) and each change as a mutation, with its cache updates and invalidations. |
| `src/lib/cache.ts` | The pure cache logic: the long poll's page into a timeline, a conversation into a list, and the persistence filter. |
| `src/lib/query-client.ts` | The one QueryClient (fresh 30 s, again on focus) and its IndexedDB persistence. |
| `src/lib/auth.ts` | `/config.json`, the dev person and the Entra sign-in. |
| `src/components/conversation.tsx` | A chat or a thread: the messages, the long poll and the compose box; the turn's status ("Starting the sandbox…", working, failed with Sand's error, stopped) and the Stop button. |
| `src/components/run-form.tsx` | The run test form of an agent's page: the persona tabs, the fields or the JSON editor, the refusal, and the run's state with polling and Cancel. |
| `src/lib/run-form.ts` | The form of an input schema, the input and the request body, the output check, the next steps of errors. |
| `src/lib/json-schema.ts` | A copy of the value check of `src/runs/json-schema.ts` (the web app is its own package); `test/web-json-schema.test.ts` at the root checks that both give the same problems. |
| `src/components/activity.tsx` | The agent's work in a turn: "Used N tools", and the list of tool calls with status, duration, arguments and result or error. |
| `src/routes/` | The Chat, Rooms and Agents pages. |
| `scripts/mock-server.ts` | The mock server. |
| `scripts/screenshots.mjs` | The screenshot script. |
| `scripts/e2e-run-form.mjs` | The Playwright test of the run test form. |
