# Changelog

## Unreleased

## 0.17.1

- Web: the sign-in no longer goes stale after the page was left open for a long time. When the API refuses a
  token (401), the page gets a new token and sends the request again; when the API refuses that one too, the page
  signs in again with a redirect. Each MSAL failure now causes that redirect, except a network failure and a sign-in
  that is already in progress (before, only a list of known codes did). Before, the person had to sign out and in.
## 0.17.0

- Registry: an agent definition can name the Orchestra projects that it works on, with the persona of lead threads
  and the persona of workers (`orchestra.projects`; Orchestra `docs/design/project-agents.md` §3). `agentplane check`
  refuses an unknown persona, a project key that is there two times, more than 50 projects, and a lead or worker on
  an agent with no personas. Optional: no change for the other definitions.
- `GET /v1/services/orchestra/projects/{key}/agents`: the agents that name the project, with their team, the lead and
  worker persona instructions (or the agent's own instructions) and the MCP servers; no identities and no Switchboard
  profiles. Only for Orchestra's service identity, the app ID in the new setting `AGENTPLANE_ORCHESTRA_APP_ID`
  (deploy profile field `orchestraAppId`); another caller gets 403, and without the setting the path answers 404.
- `GET /v1/version` has `features` (additive): `["orchestra.projects"]`.

## 0.16.1

- The deploy profile field `sandWebUrl` may have a path (`https://<Sand host>/app`, where Sand serves its web app). Before, only `https://<host>` was accepted, so the session link went to `/s/<id>` and gave 404.

## 0.16.0

- Web: a run of the test bench that runs as my work asks with the question route `owner`. While the agent waits, the
  run view shows its questions with the same answer form as a chat, and the answer goes to
  `POST /v1/runs/{id}/questions/{question}`. The error `unanswered` has a next step.

## 0.15.0

- Runs can ask their person (feature `questions.owner`). A run request with `"questions": { "route": "owner" }` (and
  `identity.mode: on-behalf-of` or `requestedBy`) makes the Sand session with the question route `parent`. When the
  agent asks, the run stays `running` and shows `questions.waiting` with the open questions; the deadline and the
  inactivity check stop while it waits. The run's person, or the caller that made the run, answers with
  `POST /v1/runs/{id}/questions/{question}` (the first answer wins; a second gets `not_open`). After the answer the
  deadline moves on by the time waited. After 7 days with no answer the run fails as `unanswered`. A webhook also goes
  out when the open questions change. `GET /v1/runs/{id}/questions` reads them from Sand. The default stays `off`:
  no change for other runs. The conversation question code moved to `src/questions.ts` (no change in behavior).

## 0.14.0

- Web: the app reads the API through TanStack Query (5.108.7), as Footing web does. A page that was open before shows
  at once when you come back to it, and loads again in the background (fresh 30 s, again on focus); a link loads its
  page's data on hover or focus. The long polls of a conversation and of a test run write into the cache; a new chat, a
  new thread, a message, an answer and a member change update the lists at once (a member change goes back when the
  server refuses it). The cache is kept in IndexedDB per person for 24 hours (cleared at sign-out, never with tokens or
  secrets). The rooms and agents pages load as their own chunks, with a "Loading…" only after 300 ms. No change to the API.

## 0.13.3

- The image uses Bun 1.4.5, and CI and the release workflow test with the same Bun. TypeScript 7 checks the code.
  No change to the API or the web app.

## 0.13.2

- Web: when the silent token request fails because the hidden MSAL iframe timed out (`timed_out`: the 24-hour SPA
  refresh token expired and the browser blocks third-party cookies), the app signs in again with a redirect. Before, the
  chat list showed the MSAL error. A guard allows one redirect a minute, so a redirect that does not help cannot loop.

## 0.13.1

- Deploy: `store.url` can also come from the environment variable `AGENTPLANE_STORE_URL` when the profile has no
  `store` (the profile field wins, the same checks apply, and a URL from it is not printed); the release workflow
  passes the secret `AGENTPLANE_STORE_URL` to the Deploy step (README, "The two stores").

## 0.13.0

- Store: a second store, sqliteless (platform ADR 0017). With `AGENTPLANE_DB_URL` (`http(s)://<host>/<db>/`) and
  `AGENTPLANE_DB_TOKEN` (its bearer token; optional only with dev sign-in) Agent Plane keeps its data in a sqliteless
  database over Hrana (`@libsql/client`) instead of the local file: no local file, no handoff library, no Litestream.
  The service refuses to start (exit 2) when the URL is set together with `AGENTPLANE_DB`, `AGENTPLANE_LEGACY_DB` or
  `AGENTPLANE_REPLICA_*`, and when the token is missing outside dev sign-in. A transient failure of the database (502,
  503, 504, a reset or refused connection, a closed stream) answers 503 with `Retry-After`, as a handoff does. Without
  the URL nothing changes: the file store with the handoff library and Litestream is the default.
  The store is now asynchronous (`src/db.ts`: `Db`/`Tx`, one write at a time in the process; `src/db-libsql.ts`), and
  the chatty paths read and write in one batch (the conversation lists, the messages poll, the names of an agent page).
  One change on the file store: a write on a copy that is not the writer now waits a short time (the handoff's 5 s) for
  the writer role, then answers 503, instead of answering 503 at once. The two stores share the schema
  (`src/schema.ts`); the CI job `test-sqliteless` runs the tests on a local sqliteless.
- Deploy: the optional profile field `store: { "url": "https://<host>/<db>/" }` (HTTPS, no credentials, query or
  fragment, a path that ends with `/`; a `token` field is refused). The token is never in the profile: the deploy reads
  it from the environment variable `AGENTPLANE_DB_TOKEN` (the release workflow: the secret `AGENTPLANE_DB_TOKEN` of the
  environment, for the Deploy step only) and stops with exit 2 when it is missing. The app then gets
  `AGENTPLANE_DB_URL` and `AGENTPLANE_DB_TOKEN` (the container app secret `agentplane-db-token`) and none of the file
  store's settings (no `AGENTPLANE_DB`, `AGENTPLANE_LEGACY_DB`, `AGENTPLANE_REPLICA_*`, `LITESTREAM_*`, no storage
  account key). The file share stays mounted at `/data` (the agent registry), and the storage account and its replica
  container stay for a rollback. `--base-only` is unchanged. A profile without `store` gives the same parameters as
  before (a test compares them with a baseline).

  Upgrade note, to move a deployment from the file to sqliteless:

  1. Stop Agent Plane, so that nothing writes (for example, deactivate its active revision). The writer does its last
     sync to Blob Storage at the stop.
  2. Get the current database: `litestream restore -o agentplane.db abs://<storage account>@sqlite/agentplane` (a
     sign-in with read access to the storage account).
  3. Import it into the Agent Plane database of sqliteless with `warden import` (the sqliteless README has the
     arguments).
  4. Set the secret `AGENTPLANE_DB_TOKEN` (the bearer token of that database) in the environment `poc`, and add
     `"store": { "url": "https://<host>/agentplane/" }` to the profile (`AGENTPLANE_POC_PROFILE`).
  5. Deploy (the release workflow, or `AGENTPLANE_DB_TOKEN=... bun scripts/deploy.ts --config <profile> --tag
     v<version>`). Check `GET /healthz` and the log line "the store is the remote database".

  To go back: remove `store` from the profile and deploy. The file store then restores its last copy from Blob
  Storage: the writes made on sqliteless are not in it (export them first with `warden` if they matter).

## 0.12.0

Needs Sand 0.37.0 or later for a run persona with `tools.mcp`. Before the first deploy the owner runs the `--base-only` step below.

- CI: run the Playwright run-form test against the built web app and mock server on Chromium.
- Store: SQLite moves from Azure Files to local WAL storage. Litestream replicates the file to Blob Storage; a Blob lease selects one writer. The write gate, last sync with `litestream sync -wait` and handover record protect revision stops. A refused write gets 503 with `Retry-After`. The agent registry stays on the file share.
  Upgrade: the owner runs `bun scripts/deploy.ts --config <profile> --base-only` once to create the private Blob container, then deploys the new image. If Blob has no replica, the first writer imports `/data/agentplane.db` after `PRAGMA integrity_check`. Keep the old file until a later start restores from Blob and the data is verified; then delete it by hand. Do not roll back to a version that writes to the share after new writes reach Blob.
- Runs: Sand enforces a persona's `tools.mcp` allowlist, including calls through the `call_tool` meta-tool. Agent Plane sends `enforce: true` on the gateway entry and refuses MCP runs unless Sand advertises `mcp-tool-enforcement` in `GET /v1/version`.

## 0.11.1

- Deploy: the optional profile field `sandWebUrl` (`https://<host>`, Sand's web app) sets `AGENTPLANE_SAND_WEB_URL`
  (Bicep parameter `sandWebUrl`). Set: the run view links the Sand session of a run. Not set: no link (as before).
  Upgrade: to get the link in the POC, the owner adds `"sandWebUrl": "https://<host of Sand's web app>"` to the JSON
  of the secret `AGENTPLANE_POC_PROFILE` (environment `poc`). No other change is necessary.
- Dependabot (`.github/dependabot.yml`): Bun packages weekly (the root and `web/`), the Dockerfile's base images and
  the GitHub Actions monthly. Minor and patch updates come in one pull request for each group.
- Docs: SQLite only (decision AP-3, 2026-12-14). No move to Postgres. For more than one file, see nquandt/sqliteless.

## 0.11.0

- Web app: the run test form on an agent's page. A form from each run persona's input schema (or a JSON editor)
  starts a real run with `POST /v1/runs` and shows its state, the output checked against the output schema, the error
  with a next step, and the Sand session; Cancel stops it. The agent detail has `runPersonas`; the run view has
  `session` (`AGENTPLANE_SAND_WEB_URL` gives its link).
- Feature (Sand E6, route `parent`): the agent of a chat or a thread can ask a question. Each Sand session of a chat
  or a thread sets `questions: { route: "parent" }` (a run keeps `off`). The messages answer has `questions` (the
  open questions of the agent, from Sand's `GET /v1/sessions/<id>/requests?status=open`) and `turn.phase: "input"`;
  `GET /v1/conversations/{id}/questions` lists them, and `POST /v1/conversations/{id}/questions/{question}` sends the
  answer of a person who can write (Sand checks it: `400 invalid_answer`; `409 not_open` when it is not open). A parked
  session shows `turn.parked: true` ("waiting for your answer") and the answer starts it again. The web app shows the
  question with a form. `FakeSand` has `ask`, `cancelRequest`, `park`, and Sand's check of an answer; a prompt with
  "ask me" makes the fake agent ask (a local run). Needs Sand 0.33.0 or later (`requires.sand.questions`); an older
  Sand shows no questions. docs/api.md, "Questions of the agent".
- Fix (web app): a path that the app does not know shows "This page does not exist" with links to the chats, the rooms
  and the agents (before: a bare "Not Found"). A room that does not exist, or where the person can invoke no agent,
  shows "This room is not available" (before: an empty channel, a composer, and the raw error).
- Fix (`agentplane agent new`): the printed Switchboard release command has `--ref v<version>`
  (`gh workflow run release.yml --repo <repo> --ref v<version> -f tag=v<version>`). Without it the run used the default
  branch, and the environment `poc` accepts only tag refs. The deploy's missing-image message names the command too.
- Change (`agentplane check`): one identity belongs to one agent. A Sand identity (`sandIdentity`, default
  `<agent>-<environment>`) or an Entra agent ID of two agents is an error (as `agentplane agent new` refuses it). One agent
  can use one identity in two environments. The test helper `agentYaml` gives each test agent its own Entra agent ID.
- Feature (run contract A5): `GET /v1/openapi.json` with a token also has each run persona that the caller may invoke,
  from the registry at the time of the request: the components `<agent>.<persona>.Input`, `.Output` and `.RunRequest`,
  and one path item `/v1/agents/<agent>/personas/<persona>` with the persona's description. With no token, the
  document is as before. A token that is not valid gets `401`. A test checks the document (every `$ref` resolves,
  valid component names, path parameters) and that it matches the registry.
- Chore: `.gitignore` has local SQLite stores (`*.db`, `-shm`, `-wal`) and `.claude/`, as the sibling repositories.
- Updates: jose 6.3.1; web: @azure/msal-browser 5.31.2, @tanstack/react-router 1.171.0, dompurify 3.5.1,
  lucide-react 1.91.0, marked 18.4.1, playwright 1.66.0, vite 8.4.2. The Footing contract in `vendor/footing` moves to
  nquandt/footing `63df286`: its `identity` takes `on-behalf-of` with `subject`, and `FEATURES` has
  `identity.on-behalf-of` (what Agent Plane 0.10.0 does). The conformance suite passes.
- Docs: the README status names 0.10.x. `docs/api.md` lists `GET /healthz`, `GET /v1/conversations` and
  `GET /v1/agents/{id}/access`. `docs/runs.md` names Sand 0.33.0 for a run for a person (R-7) and Sand 0.23.0 for S5.
- Fix (Sand E6): each Sand session of a chat, a thread or a run sets `questions: { route: "off" }`. Before, Sand's
  default for a host is `parent`: an omp `ask` waited for Agent Plane, which has no answer path, so the turn hung (a
  chat until Stop, a run until the inactivity resume). Now the agent has no `ask` tool; it decides and says its choice.
  Sand 0.33.0 or later applies the field; an older Sand ignores it.
- Fix (transcript): a read of Sand's items took one page of 500. A session with more changed items lost the newest
  ones: the cursor went to the session's last seq. `HttpSandClient` now reads every page (2000 items, Sand's most),
  and keeps the cursor where the read is complete. This also fixes the last message of a long run in `message` mode.
- Docs: the README "Compatibility" table names Sand 0.33.0 for a run for a person (R-7 shipped in 0.33.0).
- Fix (tests): no test waits on a timer for a turn of the fake Sand. The chat, conversation and thread tests use the
  fake Sand's manual mode and end each turn with `finishTurns`; times in the store come from its clock
  (`ConversationStore.timestamp`, now also used for the times of the agent's activity); the wake tests wait on
  `Waker.settled()`. These tests could fail on a slow or busy runner.

## 0.10.1

- Change (platform ADR 0016): the image is in the GitHub Container Registry, `ghcr.io/nquandt/agentplane:<tag>`, pushed
  by the release workflow with its own token (`packages: write`); no Azure Container Registry is used. The Bicep
  template declares no registry and no AcrPull role; the app pulls the public image with no credential. The deploy
  checks the tag in GHCR with an anonymous read. The release no longer deletes old images
  (`scripts/registry-cleanup.ts` is removed). The base deploy no longer makes the AcrPull role assignment (`--base-only`
  needs Contributor of the group, as the app deploy does).
- Upgrade: the registry of the old deploy (`agentplane<suffix>`) is no longer used. The package must be public after its
  first push. The app is redeployed from GHCR; a `--build local` deploy needs `docker login ghcr.io` first.

## 0.10.0

- Feature (R-7, platform ADR 0015 gaps 3 and 4): a run for a person. `POST /v1/runs` takes
  `identity: { mode: "on-behalf-of", subject: "<object ID>" }` (also `user:<object ID>`); `GET /v1/agents` lists the
  feature `identity.on-behalf-of`. A service in the invoke list names any person (Sand checks the person's grant to
  it); a person names only themselves; an agent cannot. Every Sand call of such a run (create, prompts, reads, wait,
  interrupt, archive, `DELETE /v1/sandboxes/<id>`) sends `x-sand-on-behalf-of` and no `x-sand-owner`, and
  `x-via: service:<app ID of the caller>` (none when a person called Agent Plane itself). The session policy carries
  `repositories` (Sand S7) from the new run persona field `repositories` (`input` fields and `fixed` keys); a run for a
  person with no repository list is refused with `400 invalid_request` (a persona with `git: none` gets `[]`). The run
  is private: only its caller and the person read and cancel it (not the sponsors, not the auditors). The run view
  gives `identity: { mode: "on-behalf-of", subject }`. Sand's refusals become run errors that say what to do:
  `grant_required` (also when the person revokes the grant during the run), `login_required`, `policy_required`,
  `forbidden`; `retryable` is false for `policy_required` and `forbidden`. docs/runs.md, "A run for a person".
- Change (ADR 0015 gap 4): the Sand actor of a service's run is its `requestedBy` when it sent one (then with no
  actor name), else the agent as before; every Sand call of a service's run sends `x-via: service:<app ID>`.
- Change: the output tools refuse a call without `x-sand-principal`, and the principal must be the run's owner
  (`agent:<identity>`, or `user:<object ID>` for a person's run). Sand's relay sends it on every call.
- Upgrade: an agent's run works with Sand 0.23.0 or later as before. A run for a person needs the first Sand release
  with R-7 (after 0.32.0) and, in Sand's `SAND_SERVICES`, Agent Plane's host entry with
  `"modes": ["agent-host", "app"]` (deploy profile `"mode": ["agent-host", "app"]`) and the origin service (Footing)
  with the mode `app`; each person grants the origin service in Sand. A registry persona that runs for a person needs
  `repositories` (for Footing: `input: [repoUrl, rulePackRepo]` on `author`, `input: [repoUrl]` on `publish`). The
  run store gets the columns `owner` and `repositories` at the start (no migration step).
- Docs: README status, the release (manual runs need `--ref v<tag>`, OIDC on GitHub-hosted runners, the
  `PLATFORM_DASHBOARD_*` settings are secrets), `AGENTPLANE_VERSION`, the modules and phases of docs/design.md, and
  no references to the history before the public repository.
- Docs: no names of the POC's Azure resources or other work context in the docs, the example profile and comments.
- Vendor: `vendor/footing` re-vendored from public Footing v0.3.0 (f734490); the old pin named a commit of the
  history before the public repository. The suite's conformance.yaml now names the persona files from the agent's
  folder (`sum/...`), so scripts/conformance-registry.ts no longer rewrites the paths. Same tests, same behaviour.

## 0.9.3 (2026-12-10)

- Web: no extra page scroll from the copy buttons. The "Copied" status text of a copy button is screen-reader only
  (`position: absolute`), and the button was not positioned, so the text of a message far down a long chat made the
  page taller than the window. The copy button and the message list are now `relative`. Code blocks keep their
  sideways scroll with a thin scroll bar; the copy button stays at the top right of the block.

## 0.9.2 (2026-12-10)

- Web: copy buttons. Each code block of a rendered message has a copy button (top right, on hover and keyboard
  focus) that copies the code as written; each message has a copy button that copies its Markdown source. Clipboard
  API with a fallback; the button shows "Copied" for 1.5 s. Web tests (`bun test` in `web/`), run by CI.
- Release: every job runs on a GitHub-hosted runner (`ubuntu-24.04`), the deploy too: az comes with the runner (no
  install step) and signs in with OIDC (`azure/login`). A new job `test` runs the typecheck and the tests before the
  image; the deploy runs no tests. All actions are pinned by commit SHA, the checkouts keep no credentials, and the
  tag reaches the scripts only through `env:`. The Azure identifiers and `PLATFORM_DASHBOARD_*` are read from
  environment secrets of the same name (masked in the logs), with the environment variables as the fallback.
- CI: `ubuntu-24.04`, `permissions: contents: read`, actions pinned by SHA, no persisted credentials.
- Examples: the team agent is now `lab` (a lab with samples, a scheduler API and instrument bookings);
  the mock server's chats, the tests and the screenshots in `web/docs` follow. Example e-mail addresses use
  `example.com`.
- `SECURITY.md`: report a vulnerability through GitHub's private vulnerability reporting.

## 0.9.1 (2026-12-09)

- Deploy: `scripts/deploy.ts` has no POC defaults any more. The profile (`--config <file>`) is required and has the
  tenant's values; a missing required field (`resourceGroup`, `location`, `tenantId`, `clientId`, `sandUrl`,
  `sandAudience`) stops the deploy before any change and names the field. `examples/deploy-profile.json` has every
  field. The release workflow reads the POC's profile from the secret `AGENTPLANE_POC_PROFILE` of the environment
  `poc` (its resource group too, for the registry cleanup and the dashboard registration).
- Deploy: two new profile fields reach the container: `runSandboxCleanup` (`AGENTPLANE_RUN_SANDBOX_CLEANUP`, `delete`
  or `keep`) and `webhooks` (`AGENTPLANE_WEBHOOKS`, checked as the app checks it; no secret). A webhook caller's
  `secretEnv` is read from the deploy's environment and given to the app as a container app secret.
- README: "A deploy by hand, without CI (`--build local`)" with the profile fields; a 0.9.x row in the compatibility
  table.

## 0.9.0 (2026-12-09)

- A run deletes its Sand sandbox at its end (`succeeded`, `failed`, `cancelled`, `timed_out`;
  docs/runs.md, "The end of a run"). Until now the session was only archived, and the sandbox ran on until
  Sand's idle stop. Agent Plane stores the outputs first, archives the session, then calls `DELETE /v1/sandboxes/<id>`
  as the run's actor (`agent:<identity>` for a service). A run that can still resume keeps its sandbox. A failed
  delete does not change the run: the run record has `sandboxCleanup: "failed"` (and the error), and the sweep tries
  again, 5 tries in all. `AGENTPLANE_RUN_SANDBOX_CLEANUP=keep` keeps the sandboxes for debugging (default `delete`).
  Chat sessions do not change.
- Deploy: the image is built by GitHub Actions, not by an ACR Task (`az acr build`; Task time is billed). The workflow
  `release.yml` has a new job `image` on a GitHub-hosted runner (the drover runner has no Docker engine): the same
  environment `poc` and identity, `az acr login`, then `docker/build-push-action` for linux/amd64 with the GitHub
  Actions cache; it pushes `agentplane:<tag>` when the tag is not in the registry. `scripts/deploy.ts` builds nothing:
  a missing image stops it with the two ways to get it (the workflow, or the new `--build local`, which builds with the
  local `docker buildx` and pushes). Before the deploy the workflow deletes old images (`scripts/registry-cleanup.ts`,
  unit tests): it keeps the newest 10 version tags, the tag being deployed and the live image.

## 0.8.1 (2026-12-09)

- Fix: a service's run failed at once with `internal` (Sand refused the run: the header x-sand-actor must be
  "user:<object ID>" or "agent:<id>"). Agent Plane sent the caller `service:<app ID>` as `x-sand-actor`; a
  service's run now acts in Sand as its agent (`agent:<identity>`), with the service as `x-sand-actor-name`. The fake
  Sand checks the actor as Sand does.

## 0.8.0 (2026-12-09)

- Deploy: the run settings `AGENTPLANE_RUN_TOOLS_GATEWAY=agentplane`, `AGENTPLANE_RUN_TOOLS_CALLER=service:<Sand's
  managed identity>` and `AGENTPLANE_SAND_SESSION_LIMITS=1` in `infra/main.bicep` (profile `runToolsGateway`,
  `runToolsCaller`, `sandSessionLimits`). Needs Sand 0.23.0 (`requires` of `GET /v1/version`).
- Capabilities and the session policy (platform ADR 0013 "Capabilities", Sand R-15; docs/runs.md): `capabilities`
  (`git`: none, read, push-branch; `pullRequest`: none, draft, open; default read and none) on the agent and on each
  run persona. Each run's session create sends `policy`, narrowed agent then persona (`push-branch` gets
  `branchPrefix: agent/<agent>/`). A persona with `pullRequest: none` gets no pull-request MCP server. `agentplane
  check` refuses a persona that widens its agent, and such a persona with a pull-request upstream.
- The output tools go through Sand's relay of Agent Plane's host entry (R-12): `AGENTPLANE_RUN_TOOLS_GATEWAY` is the
  host's service name (`agentplane`; the fake's default too), no `SAND_GATEWAYS` entry. A relayed call whose
  `x-sand-principal` is not the run's identity is refused.
- `agentplane check` refuses an agent identity that is also an invoking service (its sandbox could start runs as the
  service), unless `sandDeniesAgentPlaneAudience: true` says that Sand refuses it Agent Plane's audience.
- Run webhooks carry an Entra token (docs/runs.md, "Webhooks"): each `AGENTPLANE_WEBHOOKS`
  entry needs `audience` (`api://<receiver app ID>`), and each try sends `Authorization: Bearer` with an app-only
  token of Agent Plane's managed identity for it (cached until 5 minutes before it ends). A token failure is a failed
  try on the same schedule. `secretEnv` is optional now: with it, the Standard Webhooks signature is a second check.
  The docs say how a receiver sets Easy Auth (allowed application, an app role) and checks `X-MS-CLIENT-PRINCIPAL`.
- Footing's Agent Run API conformance suite runs in CI against the fake Sand (`bun scripts/conformance.ts`; vendored
  at a pinned Footing commit in `vendor/footing`, `bun run conformance`). The fake Sand's run agent sets the outputs
  through the output tools (`/v1/run-tools/mcp`), adds the numbers for the `conformance` agent and keeps its cancel
  run going until it is cancelled.
- Webhooks, resume and retention for runs (nquandt/platform ADR 0013 amendments 7 and 8, steps c and d;
  docs/runs.md, "Webhooks" and "The life of a run"):
  - `callback.url` on `POST /v1/runs`: Standard Webhooks with a thin body `{id, status, updatedAt}`, signed with the
    caller's secret, retried on a schedule (8 tries); only hosts registered for the caller (`AGENTPLANE_WEBHOOKS`).
  - A sweep (`AGENTPLANE_RUN_SWEEP_SECONDS`, default 15) moves active runs on with no read and sends the webhooks.
  - Resume: a failed turn, a stopped turn, a lost Sand session or 300 s with no Sand activity
    (`AGENTPLANE_RUN_INACTIVITY_SECONDS`) resumes the run (status `resuming`), at most 2 times, with the outputs that
    are set. A failed turn is no longer `failed` at once.
  - `expiresAt` (7 days after the end, `AGENTPLANE_RUN_RETENTION_DAYS`), `updatedAt`, `callback` and `resumes` on a
    run.
- Output tools for runs (nquandt/platform ADR 0013 amendment 6, step b; docs/runs.md, "Output tools"): a setter
  `set_<field>` for each output field and `get_outputs`, on an MCP endpoint `/v1/run-tools/mcp` that Sand reaches
  as a gateway (`AGENTPLANE_RUN_TOOLS_GATEWAY`, `AGENTPLANE_RUN_TOOLS_CALLER`). Each turn end checks the whole
  output; a hint goes out when it is not complete, and the run fails after `limits.hints` (default 3) hints with no
  progress. A run gives `outputs`, `missing` and `invalid` in every state. Without the gateway, the last message is
  read into the same outputs, with the same hints (it was one follow-up). `agentplane check` refuses an output schema
  outside the portable subset (`additionalProperties: false`, property names that fit a tool name).
- Typed runs, first cut (nquandt/platform ADR 0013, step a; docs/runs.md):
  - Registry: `runPersonas` with an input schema, an output schema, a preamble, skills, `tools.mcp`, limits and
    models; `agentplane check` checks the files, the schema subset, the grants and the size. `invoke.services`.
  - API: `POST /v1/runs` (Idempotency-Key, 202, Location, Retry-After), `GET /v1/runs/{id}` (`?wait=` at most 25 s),
    `POST /v1/runs/{id}/cancel`, `GET /v1/runs/{id}/artifacts/{name}` (404 for now),
    `GET /v1/agents/{id}/personas/{persona}`, `GET /v1/openapi.json`. Errors are problem+json. The input is checked
    (`invalid_input`); the output comes from the last message with one follow-up. A run moves on when it is read.
  - Services: an app-only token with the app role `AgentPlane.Invoke` is `service:<app ID>`. The Entra role must be
    added (docs/runs.md, "Services").
  - `GET /v1/agents` gives `kind` for each persona, and `features`, `limits`, `defaultModel` for an agent with run
    personas. The web app shows run personas as `run: <id>` and leaves them out of the new chat dialog.
  - `AGENTPLANE_SAND_SESSION_LIMITS=1` sends `limits` to Sand (S5).
- Deploy: `infra/main.bicep` declares the Azure resources and `scripts/deploy.ts` drives it (nquandt/platform
  ADR 0010). It replaces `scripts/deploy-poc.sh`, with the same names and settings. `--dry-run` runs
  `az deployment group what-if`. A release deploys only the app; `--base-only` (the owner) also deploys the base
  resources and the AcrPull role assignment. No change to the app.

## 0.7.2 (2026-12-05)

- Fix: on a phone, "Start chat" in the new chat dialog stayed gray. The dialog put the focus on the members field,
  so the agent cards were above the visible part, and no agent was selected. Now the only agent is selected when a
  person can invoke one agent, and the footer says why the button is gray ("Select an agent above" or "Write a
  message"). The dialog height uses `dvh`, so the mobile browser bars do not hide its footer.

## 0.7.1 (2026-12-05)

- Fix: `GET /v1/version` and the platform status gave the image tag (`v0.7.0`) as the version; they give `0.7.1` now,
  as the other products do. The dashboard showed the registered `0.7.0` and a live `v0.7.0` as a different version.

## 0.7.0 (2026-12-05)

- Optional: Agent Plane's status for the platform dashboard (nquandt/platform ADR 0009). With `PLATFORM_STATUS_KEY`
  and `PLATFORM_DASHBOARD_IDS`, `serve` answers the dashboard over iroh (ALPN `platform/status/1`, `src/status.ts`)
  with its version, `requires` and two checks (the registry, Sand). Without them, or when the optional dependency
  `@number0/iroh` cannot load, it is off and nothing changes. The release workflow registers each deploy when the
  repository has `PLATFORM_DASHBOARD_URL`; the step never fails a release.

## 0.6.0 (2026-12-05)

- Threads where people talk: in a thread the agent answers only a message that mentions it, `@<agent ID>` or
  `@<display name>` in any case (`src/mention.ts`; not inside an e-mail address such as `a@lab.example.com`). A message
  with no mention starts no turn: Agent Plane stores it (new table `thread_messages`: author, time, text,
  `clientRequestId`) and shows it in the thread, in order with the agent's messages. The next mention sends Sand one
  prompt with the messages since the last prompt to the agent (author, time, text) and then the question, so the agent
  keeps the context of the whole thread. A message with no mention while a turn runs is only stored; a mention while
  a turn runs is a second prompt, as before. The first message of a new thread goes to the agent (the web app starts
  a thread with an @mention). Chats are unchanged: every message goes to the agent. docs/api.md, "Threads: the agent
  answers when mentioned".
- A thread's session instructions end with a note: several people talk in the thread, and the agent sees only the
  messages that mention it, with the earlier messages in the prompt. `agentplane check` counts the note in the
  32 KiB limit.
- The API: in a thread a person's message comes from Agent Plane's store; a message with no mention has the ID
  `msg_...`, no `status` and no `turn`, and a `seq` between two transcript seqs (a decimal such as `12.000002`).
  `after` and `cursor` can be decimals. `POST .../inputs` gives `input: null` for a message with no mention.
- Web: in a thread the compose box says "Mention @<agent> to ask it", with a line under it, and typing `@` offers the
  thread's agent. A message with no mention does not show the agent as working.
- The store keeps the text of a thread's people's messages (it kept no message text before). The table is in the same
  SQLite file, thus it survives a restart and scale to zero.

## 0.5.0 (2026-12-05)

- Wake-up and keepalive of Sand and Switchboard (`src/wake.ts`, README "Wake-up and keepalive"). Agent Plane sends
  `GET <url>/healthz` to `AGENTPLANE_SAND_URL` and the new `AGENTPLANE_SWITCHBOARD_URL` when it starts, at a
  person's authenticated request after 240 s with no ping, and every 240 s while a person's last request is at most
  600 s old or a turn runs. Then nothing, so both scale to zero. A cold Switchboard needs about 26 s and a new
  session waits 30 s for its MCP servers: before, the first chat after a quiet time could get no gateway tools.
  `AGENTPLANE_WAKE=off` turns it off; `AGENTPLANE_WAKE_INTERVAL_SECONDS`, `_IDLE_SECONDS`, `_TURN_SECONDS` and
  `_TIMEOUT_SECONDS` set the times. Each round is one log line `agentplane: wake (<reason>): ...`.
- Agent Plane scales to zero in the POC (`scripts/deploy-poc.sh`: 0 to 1 replica, HTTP scaling, cooldown 300 s), and
  the deploy sets `AGENTPLANE_SWITCHBOARD_URL` (docs/design.md, "Scale to zero").
- Web: a hidden tab sends no polls (the lists and the conversation's long poll); when it is shown again it loads at
  once. A forgotten tab no longer keeps Agent Plane, Sand and Switchboard up.

## 0.4.1 (2026-12-04)

- The session instructions of an agent with grants have one more header line: its gateway tools (`<upstream>__*`) are
  MCP tools to call directly, not through eval, a script or a shell. In a test chat the model tried `eval` with the
  harness's tool helper, got "Unknown tool" and said the tools were missing. A new session gets the line; an existing
  sandbox keeps the instructions it was made with.

## 0.4.0 (2026-12-04)

- The page of an agent: `GET /v1/agents/{id}` gives `{ agent: AgentDetail, access }` (docs/api.md): the sponsors,
  maintainers and invokers (with names when known, and the groups with `member` for the caller), the personas (the
  first is the default) with the session instructions, the grants with their tool patterns (`<upstream>__*`) and the
  session's `mcp`, and the environments with their pools. No identities, Switchboard profiles or elevations.
  Changed: it was `{ agent, view: "maintainer" | "invoker" }` for a maintainer or an invoker and 403 for others; now
  every signed-in caller sees it, and only invokers, maintainers and auditors get the instructions.
- Web: the agent page `/agents/:id`, with "Start a chat" (with a chosen persona) and "Chat as <persona>". The Agents
  list and the agent's name and avatar in a conversation header link to it.
- The agent's work in a conversation: `GET /v1/conversations/{id}/messages` also gives `activity` (docs/api.md,
  `Activity`): the tool calls of each turn, with name, status (running, ok, error, canceled), duration, arguments and
  a short result or error (each at most 2048 characters), and the sub-agents, background jobs and notices of Sand's
  transcript. `Message.turn` is the turn of a message. The store keeps the time when an item ended (`item_ends`).
- Web: under a person's message, "Used N tools" (with "1 failed" and a spinner while one runs) opens to the list of
  the turn's work; a failed tool shows its arguments and its error.
- The fake Sand of the tests and of `serve --dev` makes a tool call that runs during the turn, and a failed
  `github__get_me` when the message names GitHub.
- Stop a running turn: `POST /v1/conversations/{id}/interrupt` (the people who can write) calls Sand's session
  interrupt as the agent host, with the member as the actor. The store records who stopped which prompt
  (`interrupts`); that person's message has status `stopped`.
- `GET /v1/conversations/{id}/messages` also gives `turn` (docs/api.md, `Turn`): `starting` (the sandbox starts),
  `working`, `failed` with Sand's error, `stopped` with who stopped it, or `idle`. A change of the phase ends a long
  poll.
- Web: "Starting the sandbox…" and "<agent> is working…", with a Stop button for the people who can write; "<name>
  stopped the turn"; a failed turn shows Sand's error under "could not finish the last turn".
- Web: the persona picker of a new chat says "Default (<first persona>)", the persona that the server uses.

## 0.3.0 (2026-12-04)

- `agentplane agent new <id>`: scaffold a new agent in a registry (platform `docs/agent-onboarding.md`). It writes
  `agents/<id>.yaml` and `agents/<id>/personas/<persona>.md` from flags (no prompts), checks them with the whole
  registry in a copy, and writes only when the registry stays valid. It prints the steps that a person must do, with
  the commands: the Entra agent identity (Sand's `scripts/setup-identities.ts`), the Sand identities entry, the
  `agentHost.identities` line and the deploy, the model login (`sand admin agent-login`), the Switchboard identities
  entry and rules, and the pull request. It never makes an identity or changes a deployment.
  - With no `--entra-agent-id` it writes nothing and prints how to make the identity; `--dry-run` writes nothing.
  - It refuses an agent that is there, and a Sand identity or an Entra agent ID that another agent has.
- No change to the server or the registry schema.

## 0.2.0 (2026-12-04)

- A Sand session of an agent gets its instructions and its gateway tools (`POST /v1/sessions`):
  - `instructions`: a header with the agent's display name, ID and description, the persona's ID and description,
    then the text of the persona's instructions file. At most 32 KiB: a larger one is an error of the registry
    (`agentplane check`), read when the registry loads.
  - `mcp: { servers: { <gateway>: { gateway: <gateway>, tools: ["<upstream>__*", ...] } } }`, one pattern for each
    grant. No grants: no `mcp`. `AGENTPLANE_SAND_GATEWAY` names the gateway (default `default`).
- Changed: a conversation with no persona chosen uses the agent's first persona (its instructions, the label
  `agentplane.persona` and `persona` of the conversation). It was no persona.
- `switchboardProfile` of a persona is still not sent: Sand's API has no field for it.
- Requires Sand 0.19.1 or later (`GET /v1/version`, README "Compatibility"): Sand 0.19.1 takes `mcp` and
  `instructions`.

## 0.1.1 (2026-12-04)

- CI: the release workflow runs on the self-hosted runner: `setup-bun` without its cache, an Azure CLI install step,
  and `scripts/deploy-poc.sh` is executable. No change to the app. (The `v0.1.0` release run failed in `setup-bun`.)

## 0.1.0 (2026-12-04)

- Deploy: Agent Plane has its own resource group, registry, environment, identity and storage
  (platform ADR 0008). A tag `v<version>` runs `release.yml`, which deploys to the POC.
- Breaking (deploy): the image has no agent registry. `AGENTPLANE_REGISTRY` is `/data/registry` on the file share;
  `nquandt/agents` publishes it.
- `GET /v1/version` (no sign-in): the version, the API version (1) and what this version needs from Sand.

- Fix: the default Sand harness is `omp`. Sand refuses `claude` (that harness is turned off).

- Phase 1b, the chat API (docs/api.md): chats with members, rooms and threads, messages from Sand's transcript with
  a long poll, `/v1/me`, `/v1/people`, `/config.json`. A chat is private to its members; a thread is open to the
  invokers of its agent.
- `HttpSandClient` for the Sand agent host contract, with a token from a managed identity. `FakeSand` has Sand's item
  shapes and answers after a delay (`AGENTPLANE_FAKE_SAND_DELAY_MS`).
- The store has members, people, the conversation kind, team, status and last activity. A phase 1 database opens.
  `AGENTPLANE_DB_JOURNAL=delete` for Azure Files.
- Dev people (`AGENTPLANE_DEV_PEOPLE`, `examples/dev-people.json`) and the dev header `x-agentplane-name`. The Entra
  `name` claim is on the caller.
- The web app from `web/dist` at `/`, with a CSP for MSAL. A `Dockerfile` that runs as a non-root user.
- Changed: the phase 1 path `POST /v1/agents/{id}/conversations` makes a chat (or a thread with
  `visibility: "team"`). The refusal to write in a chat is `not_member` (it was `not_visible`).

- Phase 1 against a fake Sand: SQLite conversation store, conversation API, events read from Sand, `SandClient`
  and `FakeSand`, `sandIdentity` on an environment. An agent can read the conversations where it is an actor.
- Phase 0 scaffold: registry schema and checks, access checks, read-only API, Entra and dev sign-in.
