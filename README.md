# agentplane

Agent Plane owns agents: their definitions, their identities, who may talk to them, and their conversations. It
runs agents on [Sand](https://github.com/nquandt/sand) compute, and agents get tools through
[Switchboard](https://github.com/nquandt/switchboard). Orchestra and Teams are its clients.

Status: **0.11.x**: the chat API (phase 1b), threads with mentions, the questions of the agent, and typed runs for services, also runs for a person (R-7). The design and the decisions are in the platform repository:
[docs/agent-plane.md](https://github.com/nquandt/platform/blob/main/docs/agent-plane.md),
[ADR 0006](https://github.com/nquandt/platform/blob/main/docs/adr/0006-private-work-is-the-person-shared-work-is-the-agent.md)
and [ADR 0007](https://github.com/nquandt/platform/blob/main/docs/adr/0007-agent-plane-owns-agents.md).

## What it has

- The registry schema (`src/registry/schema.ts`): one YAML file for each agent, and a pools file.
- `agentplane check <folder>`: checks a registry. Use it in the CI of the registry repository.
- `agentplane agent new <id>`: scaffolds a new agent in a registry and prints the steps that need a person (see
  "Add an agent").
- The access checks (`src/access.ts`): invoke, maintain, read and write a conversation, and agent-to-agent calls
  (both sides must declare the edge; one hop only).
- The chat API ([docs/api.md](docs/api.md), Teams semantics): private **chats** with members, **rooms** (one for each
  team) with **threads**, messages read from Sand's transcript, and a long poll. The phase 0 and phase 1 paths stay.
- Threads where people talk (0.6.0): in a thread the agent answers only a message that mentions it (`@lab`,
  `@Lab`, `@Sandbox Agent`). The other messages are stored by Agent Plane and shown in the thread; the next
  mention sends them to the agent before the question, so the agent has the whole thread
  ([docs/api.md](docs/api.md), "Threads: the agent answers when mentioned"). A chat sends every message to the agent.
- Questions of the agent (Sand E6, route `parent`): in a chat or a thread, the agent can ask. The question shows in
  the conversation with a form, and a person who can write answers it; the answer goes to Sand. With Sand 0.33.0 or
  later ([docs/api.md](docs/api.md), "Questions of the agent"). A run has no questions (route `off`).
- A conversation store (SQLite). It keeps conversations, members, actors, the people who signed in, references to
  Sand, and the people's messages of threads (`thread_messages`). It keeps no other message text.
- `HttpSandClient`: the Sand agent host contract (sand `docs/agent-host.md`, section 11), with an app-only token
  from a managed identity. `FakeSand` for the tests and a local computer.
- A Sand session of an agent gets the agent's instructions (a header with its name and description, then the file of
  the conversation's persona; no persona chosen: the agent's first persona) and the gateway tools of its grants
  (`<upstream>__*` for each grant, on the gateway `AGENTPLANE_SAND_GATEWAY`).
- Typed runs ([docs/runs.md](docs/runs.md), platform ADR 0013): run personas with input and output schemas,
  `POST /v1/runs`, `GET /v1/runs/{id}` with a long poll, cancel, problem+json errors, and `GET /v1/openapi.json`
  (with a token, it has the schemas of each run persona that the caller may invoke).
  Services call with the app role `AgentPlane.Invoke`. A run can be a person's work (R-7, `identity.mode:
  on-behalf-of`): the person's logins in Sand, the run's repository list, private to the caller and the person.
- Entra sign-in (scope `AgentPlane.Use`; app role `AgentPlane.Invoke` for a service) and a dev sign-in from headers, with a list of dev people for the web app.
- The web app (`web/dist`) at `/`, and a `Dockerfile`.

Agent Plane calls Switchboard only to wake it (below); an agent's tools reach it through Sand's gateway. There is
no Teams connector yet. See [docs/design.md](docs/design.md) for the next phases.

## Use

```bash
bun install
bun test
bun run typecheck
bun src/main.ts check examples/registry

# Local server: dev sign-in (headers give the caller; only on 127.0.0.1) and a fake Sand
AGENTPLANE_REGISTRY=examples/registry AGENTPLANE_DEV_AUTH=1 AGENTPLANE_FAKE_SAND=1 \
  AGENTPLANE_DEV_PEOPLE=examples/dev-people.json bun src/main.ts serve

ADA='-H x-agentplane-principal:user:00000000-0000-0000-0000-00000000a001 -H x-agentplane-name:Ada -H x-agentplane-groups:00000000-0000-0000-0000-00000000b002'
curl -s $ADA -H content-type:application/json localhost:8080/v1/chats \
  -d '{"agentId":"lab","content":"What is the status of sample 42?","clientRequestId":"c1"}'
curl -s $ADA "localhost:8080/v1/conversations/<id>/messages?after=0&wait=20"
```

`examples/dev-people.json` is the same list as the web app's `web/scripts/dev-people.json`: Ada (the lab sponsor,
in the lab team), Ben (lab and payments), Chloe (payments: an outsider to the lab team) and Dan (engineers only: the
platform agent).

| Setting | Meaning |
| --- | --- |
| `AGENTPLANE_REGISTRY` | The registry folder. The service does not start if the registry has an error. |
| `PORT` | Default 8080. |
| `AGENTPLANE_HOSTNAME` | The address to listen on. Default `0.0.0.0`; `127.0.0.1` with dev sign-in. |
| `AGENTPLANE_TENANT_ID`, `AGENTPLANE_CLIENT_ID` | Entra sign-in. The client ID is the app of Agent Plane's API. |
| `AGENTPLANE_WEB_CLIENT_ID` | The app ID that the web app signs in with. Default: `AGENTPLANE_CLIENT_ID`. The scope is always `api://<AGENTPLANE_CLIENT_ID>/AgentPlane.Use`. |
| `AGENTPLANE_DEV_AUTH=1` | No sign-in; the caller comes from `x-agentplane-principal`, `-name`, `-groups`, `-roles`, `-chain`. Never in a deployment. |
| `AGENTPLANE_DEV_PEOPLE` | With dev sign-in: a JSON file of `{ principal, name, groups, roles }`. `/config.json` gives it as `devPeople`. |
| `AGENTPLANE_ENVIRONMENT` | The environment of the definitions to use. Default `dev`. |
| `AGENTPLANE_DB` | The SQLite file on local disk. Default: in memory. The deployment uses `/var/lib/agentplane/agentplane.db`. |
| `AGENTPLANE_REPLICA_ACCOUNT`, `AGENTPLANE_REPLICA_CONTAINER`, `AGENTPLANE_REPLICA_PATH` | The Blob account, private container and prefix. Set all three to enable the shared handoff library. |
| `AGENTPLANE_REPLICA_ENDPOINT`, `AGENTPLANE_REPLICA_SYNC_INTERVAL` | Optional Blob endpoint for an emulator and Litestream sync interval. |
| `AGENTPLANE_LEGACY_DB` | Old database on the file share. Imported only when the Blob replica is empty. |
| `LITESTREAM_REPLICA_URL`, `LITESTREAM_AZURE_ACCOUNT_KEY` | Litestream's replica address and Blob credential. The deploy sets the address and stores the key as a secret. |
| `AGENTPLANE_DB_URL` | The other store: a sqliteless database over Hrana, `http(s)://<host>/<db>/`. Set: no local file, no handoff, no Litestream. Not with `AGENTPLANE_DB`, `AGENTPLANE_LEGACY_DB` or `AGENTPLANE_REPLICA_*` (the service does not start). See "The two stores". |
| `AGENTPLANE_DB_TOKEN` | The bearer token of the database at `AGENTPLANE_DB_URL`. Required, except with dev sign-in (a local open sqliteless). |
| `AGENTPLANE_SAND_URL` | Sand's API. Set: the conversations run on Sand. |
| `AGENTPLANE_SAND_AUDIENCE` | The audience of Sand's API, for example `api://<app ID of Sand's API>`. The token comes from `DefaultAzureCredential` (a managed identity; `AZURE_CLIENT_ID` for a user-assigned one). |
| `AGENTPLANE_SAND_HARNESS` | The harness of new sessions. Default `omp` (Sand has turned off the `claude` harness). |
| `AGENTPLANE_SAND_MODEL` | Optional. The model of new sessions (`<provider>/<model>`). Default: Sand's default for the owner. |
| `AGENTPLANE_SAND_BACKEND` | Sand's cloud backend. Default `cloud`. |
| `AGENTPLANE_SAND_GATEWAY` | The MCP gateway of Sand whose tools a session gets for the agent's grants. Default `default`. |
| `AGENTPLANE_FAKE_SAND=1` | The conversations run on an in-memory fake Sand. Only with dev sign-in, and not with `AGENTPLANE_SAND_URL`. |
| `AGENTPLANE_RUN_TOOLS_GATEWAY`, `AGENTPLANE_RUN_TOOLS_CALLER` | The output tools of runs: the name of Agent Plane's agent-host entry in Sand's `SAND_SERVICES` (its relay has `mcp: true`; `agentplane`), and `service:<app ID of Sand's managed identity>` (docs/runs.md, "Output tools"). Not set: a run's output is its last message. With the fake Sand they are on. |
| `AGENTPLANE_WEBHOOKS`, `AGENTPLANE_RUN_SWEEP_SECONDS`, `AGENTPLANE_RUN_INACTIVITY_SECONDS`, `AGENTPLANE_RUN_RETENTION_DAYS` | Runs: the callback hosts, the receiver's Entra audience (a token of the managed identity on each try) and an optional secret (by variable name) of each caller, the sweep of active runs (default 15 s), the inactivity before a resume (default 300 s), and the days a run is kept after its end (default 7). docs/runs.md, "Webhooks". |
| `AGENTPLANE_RUN_SANDBOX_CLEANUP` | At a run's end (`succeeded`, `failed`, `cancelled`, `timed_out`): `delete` its Sand sandbox (default) or `keep` it, for debugging. A failed delete is tried again at the sweep, 5 tries in all. docs/runs.md, "The end of a run". |
| `AGENTPLANE_SAND_SESSION_LIMITS=1` | Send a run's deadline and turn limit to Sand (`limits`, Sand S5; a Sand without it refuses the field). Default off: Agent Plane checks the deadline at each read. |
| `AGENTPLANE_SAND_WEB_URL` | Optional. Sand's web app (`https://<Sand host>/app`). Set: the run view gives a link to the run's session, `<URL>/s/<session ID>` (docs/runs.md). Not set: only the session ID. The deploy sets it from the profile field `sandWebUrl`. |
| `AGENTPLANE_ORCHESTRA_APP_ID` | Optional. The app (client) ID of Orchestra's service identity, which has the app role `AgentPlane.Invoke`. Set: it alone may call `GET /v1/services/orchestra/projects/{key}/agents` (docs/api.md, "Orchestra's path"). Not set: that path answers 404. The deploy sets it from the profile field `orchestraAppId`. |
| `AGENTPLANE_FAKE_SAND_DELAY_MS` | The time of a fake turn. Default 1500, so that the web app shows the "working" state. |
| `AGENTPLANE_WEB_DIR` | The built web app. Default `<repo>/web/dist`. |
| `AGENTPLANE_VERSION` | The version that `GET /v1/version` gives. Default: the version in `package.json`. The deploy sets the image tag. |
| `AGENTPLANE_SWITCHBOARD_URL` | Optional. Switchboard, to wake and keep alive together with Sand (below). Not set: no Switchboard ping. |
| `AGENTPLANE_WAKE` | `off`: no pings to Sand and Switchboard. Default on. |
| `AGENTPLANE_WAKE_INTERVAL_SECONDS` | The keepalive period, and the quiet time after which a person's request pings at once. Default 240. |
| `AGENTPLANE_WAKE_IDLE_SECONDS` | How long after the last request of a person the keepalive goes on. Default 600. |
| `AGENTPLANE_WAKE_TURN_SECONDS` | A conversation that is `working` counts as activity while its last activity is at most this old. Default 1800. |
| `AGENTPLANE_WAKE_TIMEOUT_SECONDS` | The most time that one ping waits. Default 60 (a cold Switchboard answers after about 26 s). |

With no Sand (no `AGENTPLANE_SAND_URL` and no fake), the conversation paths answer 503.

### Wake-up and keepalive of Sand and Switchboard

Sand's control plane and Switchboard scale to zero, and so does Agent Plane in the POC. A cold Switchboard needs
about 26 s, and a new agent session waits 30 s for its MCP servers. So Agent Plane sends `GET <url>/healthz` (no
auth) to `AGENTPLANE_SAND_URL` and `AGENTPLANE_SWITCHBOARD_URL`, and to no other address:

- when the process starts (a cold start of Agent Plane means that a person just opened it);
- at a person's authenticated request (`/v1/...`) after a quiet time of `AGENTPLANE_WAKE_INTERVAL_SECONDS` with no
  ping; `/healthz`, `/v1/version`, `/config.json`, the web app's files, refused sign-ins and agents' calls do not count;
- every `AGENTPLANE_WAKE_INTERVAL_SECONDS` while the last request of a person is at most
  `AGENTPLANE_WAKE_IDLE_SECONDS` old, or a conversation's turn runs (`working`).

Then nothing: Sand and Switchboard scale to zero after their cooldown. Each round is one log line, for example
`agentplane: wake (activity): sand 200 in 140 ms, switchboard 200 in 25890 ms`. A hidden tab of the web app sends no
polls, so a forgotten tab does not keep the products up.

## Container

```bash
docker build -t agentplane .
docker run -p 8080:8080 -v <registry>:/registry:ro -v agentplane-data:/var/lib/agentplane \
  -e AGENTPLANE_REGISTRY=/registry -e AGENTPLANE_DB=/var/lib/agentplane/agentplane.db ... agentplane
```

The image builds the web app when `web/package.json` is there. It runs `bun src/main.ts serve` as the user `bun`
on port 8080.

## Compatibility

| Agent Plane | Sand | Sand agent host API |
|---|---|---|
| 0.13.x | As 0.12.x | 1 |
| 0.12.x | As 0.11.x. A run persona with `tools.mcp` needs Sand 0.37.0 or later (the `mcp-tool-enforcement` feature in `GET /v1/version`); Agent Plane refuses such a run when the feature is absent. Runs without MCP tools: as 0.11.x | 1 |
| 0.11.x | As 0.10.x. Chat/thread questions need Sand 0.33.0 (0.33.1 for parked sessions); older Sand shows none. Runs set `questions: { route: "off" }`, which older Sand ignores. | 1 |
| 0.10.x | 0.23.0 or later for an agent's run; a run for a person (R-7) needs Sand 0.33.0 or later and Agent Plane's `SAND_SERVICES` entry with the modes `["agent-host", "app"]` | 1 |
| 0.9.x | 0.23.0 or later (as 0.8.x; a run's end deletes its sandbox with `DELETE /v1/sandboxes/<id>`) | 1 |
| 0.8.x | 0.23.0 or later (runs: `policy` R-15, `limits` S5, the host relay R-12) | 1 |
| 0.3.x | 0.19.1 or later | 1 |
| 0.2.x | 0.19.1 or later (`mcp` and `instructions` on `POST /v1/sessions`) | 1 |
| 0.1.x | 0.18.0 or later | 1 |

`GET /v1/version` gives the deployed version, the API version of Agent Plane and what it needs from Sand.
A breaking change of Sand's agent host API follows platform `docs/releases.md`: Sand's release notes name the break,
and Agent Plane has an open pull request for it.

## Release and deploy

Agent Plane deploys alone, into its own resource group (platform ADR 0008). The Azure
resources and the settings of the deployment (the environment variables above, and the scale: 0 to 1 replica, HTTP
scaling with the default cooldown of 300 s) are in `infra/main.bicep`; `bun scripts/deploy.ts` drives it (platform
ADR 0010). The image is in the GitHub Container Registry, `ghcr.io/nquandt/agentplane` (ADR 0016): public, so the app pulls
it with no credential. No Azure Container Registry is used, and no ACR Task builds images.

### A deploy by hand, without CI (`--build local`)

This is the path of a new tenant, or of any deploy without GitHub Actions. It needs `az` (signed in), `bun`, `git`,
and Docker with `buildx`.

1. Write a profile, outside the repository: a copy of [`examples/deploy-profile.json`](examples/deploy-profile.json)
   with the tenant's values. It has identifiers only, never a credential. There are no defaults: a missing required
   field stops the deploy before any change, and names the field.
2. The first time (the owner): `bun scripts/deploy.ts --config <profile> --base-only`
   makes or updates the identity, the log workspace, the environment, the storage account, its file share and the private Blob replica container.
3. `bun scripts/deploy.ts --config <profile> --dry-run --tag v<version>` shows the changes
   (`az deployment group what-if`) and changes nothing.
4. `bun scripts/deploy.ts --config <profile> --tag v<version> --build local` builds the image with the local
   `docker buildx` (linux/amd64, one manifest), pushes it to `ghcr.io/nquandt/agentplane` when the tag is not there
   (run `docker login ghcr.io` first), and deploys. Without `--build local` the deploy builds no image: a missing
   `ghcr.io/nquandt/agentplane:<tag>` stops it and says how to get it.

| Profile field | Required | The setting |
| --- | --- | --- |
| `resourceGroup`, `location` | yes | The resource group (the names of the resources come from it) and its region. |
| `tenantId`, `clientId` | yes | `AGENTPLANE_TENANT_ID`, `AGENTPLANE_CLIENT_ID` (the app of Agent Plane's API). |
| `sandUrl`, `sandAudience` | yes | `AGENTPLANE_SAND_URL` (`https://<host>`), `AGENTPLANE_SAND_AUDIENCE` (`api://<app ID of Sand's API>`). |
| `switchboardUrl` | no | `AGENTPLANE_SWITCHBOARD_URL`. Not set: no Switchboard ping. |
| `sandWebUrl` | no | `AGENTPLANE_SAND_WEB_URL` (`https://<host>[/<path>]`, Sand's web app: `https://<Sand host>/app`). Set: the run view links the Sand session of a run. Not set: no link. |
| `runToolsGateway`, `runToolsCaller` | no, both or neither | `AGENTPLANE_RUN_TOOLS_GATEWAY` (`agentplane`), `AGENTPLANE_RUN_TOOLS_CALLER` (`service:<app ID of Sand's managed identity>`). |
| `sandSessionLimits` | no | `"1"`: `AGENTPLANE_SAND_SESSION_LIMITS=1` (Sand 0.23.0 and later). |
| `runSandboxCleanup` | no | `AGENTPLANE_RUN_SANDBOX_CLEANUP`: `delete` (the default) or `keep`. |
| `orchestraAppId` | no | `AGENTPLANE_ORCHESTRA_APP_ID` (a GUID: the app ID of Orchestra's service identity). Not set: Orchestra's path answers 404. |
| `store` | no | `{ "url": "https://<host>/<db>/" }`: the sqliteless store (`AGENTPLANE_DB_URL`). The token comes from the deploy's environment variable `AGENTPLANE_DB_TOKEN`, never from the profile. Not set: the URL from `AGENTPLANE_STORE_URL`, if set; otherwise the file store. See "The two stores". |
| `webhooks` | no | `AGENTPLANE_WEBHOOKS`: the list `[{ caller, hosts, audience, secretEnv? }]` (or its JSON text), checked as the app checks it. No secret: a field other than these four is refused. |

A webhook caller's `secretEnv` names an environment variable. The deploy reads it from its own environment (set it in
the shell before the deploy; it is never printed), checks it (`whsec_` and base64 of at least 24 bytes), and gives it
to the app as a container app secret (`webhook-secret-<n>`) behind that variable. A missing or invalid secret stops
the deploy.

### SQLite handoff

The deployed database is on local disk in WAL mode. Litestream replicates it to a private Blob container, and a Blob lease selects one writer. The registry remains on the Azure Files share.

Upgrade from a deployment that kept the database on Azure Files:

1. The owner runs `bun scripts/deploy.ts --config <profile> --base-only` once to create the Blob container.
2. Deploy the new image. If the replica is empty and `/data/agentplane.db` exists, the first writer copies it, checks `PRAGMA integrity_check`, and starts replication.
3. Keep the old file until a later start has restored from Blob and the data is verified. Then delete `/data/agentplane.db` by hand from the share.

Do not roll back to an image that uses the share database after the new version has written to Blob; that old image will reopen the stale file.

### The two stores

- **The file (the default).** The SQLite file on local disk with the handoff library and Litestream ("SQLite
  handoff", above).
- **sqliteless** (platform ADR 0017). The data is in a database of a sqliteless server (`nquandt/sqliteless`), reached
  over Hrana (`POST /<db>/v2/pipeline`, a bearer token for each database). sqliteless keeps the lease, the restore and
  Litestream; the app has no local database. The deploy uses it when the profile has
  `"store": { "url": "https://<host>/<db>/" }`; it reads the token from the environment variable `AGENTPLANE_DB_TOKEN`
  (the release workflow: the environment secret of the same name, for the Deploy step only), stops with exit 2 when
  it is missing, and gives it to the app as the container app secret `agentplane-db-token`. The app gets
  `AGENTPLANE_DB_URL` and `AGENTPLANE_DB_TOKEN` and none of the file store's settings. The share stays mounted (the
  registry), and the storage account and its replica container stay for a rollback. To move a deployment, see
  CHANGELOG.md (the upgrade note of the sqliteless store).
- The URL can also come from the deploy's environment variable `AGENTPLANE_STORE_URL` when the profile has no `store`
  (the profile field wins; the same checks apply, and the token is required as above). The release workflow passes the
  environment secret `AGENTPLANE_STORE_URL` to the Deploy step only, so that the profile and the log do not name the
  host of the database; the deploy does not print a URL that came from it.

Both stores give the same `Db` (`src/db.ts`): the writes of the process run one at a time, and a change with more than
one write is one transaction or one batch. This is of one process, as are the sweeps and the webhook pass: keep
`maxReplicas` at one with either store. A transient failure of sqliteless answers 503 with `Retry-After`.

Local test on sqliteless: run the image `ghcr.io/nquandt/sqliteless` with Azurite (as the CI job `test-sqliteless`
does, `SQLITELESS_OPEN=true`), then `AGENTPLANE_TEST_SQLITELESS_URL=http://localhost:7775/app/ bun test`. The store
tests then share that one database (`test/test-db.ts` empties it before each test).

### Release (CI)

Push a tag `v<version>` (the version in `package.json`): the workflow `release.yml` tests, builds the image
`ghcr.io/nquandt/agentplane:v<version>` with GitHub Actions (job `image`, on a GitHub-hosted runner, `docker/build-push-action`
with the GitHub Actions cache, pushed to GHCR with the workflow's token), and deploys it with
`bun scripts/deploy.ts --config <profile>`. A manual run of the workflow redeploys a tag (the image of a tag in the
GHCR is not built again). The environment `poc` accepts tag refs only, so a manual run names the tag twice:
`gh workflow run release.yml --ref v<version> -f tag=v<version>`. The profile is the secret `AGENTPLANE_POC_PROFILE` of the environment `poc` (the JSON of
the profile); without it the workflow stops. A webhook secret named by `secretEnv` is added to the `env` of the deploy
step, from an environment secret of the same name.
- Every job runs on a GitHub-hosted runner (`ubuntu-24.04`). Azure sign-in is OIDC (`azure/login`): the deploy app
  has a federated credential for the environment `poc` of this repository (subject
  `repo:<owner>/agentplane:environment:poc`). `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` are
  environment secrets of `poc` (an environment variable of the same name is the fallback, not masked in the logs).
- The package `ghcr.io/nquandt/agentplane` must be public (the app pulls it with no credential). A redeploy of a tag
  that is in GHCR does not build it again.
- A release deploys only the app: the deploy app is Contributor of the group. `--base-only` is the owner's (above).

The image has no agent registry. The `nquandt/agents` repository publishes the definitions to `/data/registry` on
Agent Plane's file share and restarts the app.

### The platform dashboard (optional)

Agent Plane can show on the platform dashboard (nquandt/platform ADR 0009). Nothing changes until the owner sets,
in the `poc` environment of this repository:

- the secret `PLATFORM_STATUS_KEY` (64 hexadecimal characters, `openssl rand -hex 32`; keep it, so the endpoint ID
  does not change) and the secret `PLATFORM_DASHBOARD_IDS` (the `endpointId` of the dashboard's
  `GET /v1/version`): the deploy gives them to the app, and Agent Plane answers the dashboard over iroh
  (`src/status.ts`, `src/vendor/platform-status.ts`). Both are needed; without them the status is off.
- the secrets `PLATFORM_DASHBOARD_URL` and `PLATFORM_DASHBOARD_AUDIENCE`: the release workflow registers each deploy.
  (For each `PLATFORM_DASHBOARD_*` setting, an environment variable of the same name is the fallback.)
  The deploy app needs the app role `Platform.Register` on the dashboard's app. The step never fails a release.

The status is optional in the code too: when `@number0/iroh` (an optional dependency) cannot load, or the endpoint
cannot bind, Agent Plane logs one line and runs as before. Its checks report only what Agent Plane knows (the
registry, whether Sand is set); they never call Sand, so the dashboard does not wake it.

## A registry

```text
pools.yaml               the pools (Sand backends with an owner) that agents can run on
agents/<id>.yaml         one agent; the file name is the ID
agents/<id>/...          files that the agent names, such as persona instructions
```

Run personas (`runPersonas`) and their schema files are in [docs/runs.md](docs/runs.md).

A persona's instructions file, with the header that Agent Plane adds, must be at most 32 KiB (Sand's limit on
`instructions`). A larger file is an error of the registry.

`examples/registry` is a full example. All IDs in it are placeholders.

## Add an agent

The whole flow, with the owner of each step, is platform
[docs/agent-onboarding.md](https://github.com/nquandt/platform/blob/main/docs/agent-onboarding.md). The command does
the registry part and prints the rest:

```bash
# 1. No identity yet: writes nothing, prints the Entra command (Sand's scripts/setup-identities.ts)
bun src/main.ts agent new docs-helper --registry ../agents --description "Answers questions about the platform docs."   --team platform --sponsor <object ID> --invoke-group <group ID> --grant github:read --grant ado:read --tenant <tenant ID>

# 2. After a person made the identity: the same command with its client ID writes the files
bun src/main.ts agent new docs-helper ... --entra-agent-id <client ID>
```

It writes `agents/<id>.yaml` and `agents/<id>/personas/<persona>.md`, only when the registry with them has no error.
Then it prints the Sand identities entry, the `agentHost.identities` line, the deploy commands, the model login
(`sand admin agent-login <identity> github-copilot`), the Switchboard identities entry and rules, and the pull
request commands. It never makes an identity or changes a deployment. `bun src/main.ts agent new --help` lists the
options (`--dry-run`, `--pool`, `--persona`, `--git-repo`, `--github-app`, `--sand-identity`, `--blueprint`, ...).
