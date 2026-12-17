# Design

The cross-product design is in the platform repository, `docs/agent-plane.md`. This page records what is inside
Agent Plane.

## Modules

| Module | What it does |
| --- | --- |
| `src/registry/schema.ts` | The schema of one file (zod). |
| `src/registry/load.ts` | Reads a registry folder. A registry with an error is refused as a whole. |
| `src/registry/check.ts` | The checks across files: pools, A2A edges, elevations, persona files, one identity for one agent, the personas of the Orchestra link. |
| `src/registry/instructions.ts` | What a Sand session of an agent gets: the instructions (header and persona file, at most 32 KiB) and the gateway tools of the grants. |
| `src/auth.ts` | Turns a request into a `Caller` (Entra or dev). |
| `src/access.ts` | The decisions, each with a reason code. |
| `src/api.ts` | The HTTP API ([api.md](api.md)). |
| `src/messages.ts` | Sand's transcript items as chat messages. |
| `src/mention.ts` | A thread's mention of the agent, and the prompt of a mention with the messages since the last prompt (0.6.0). |
| `src/store.ts` | The conversation store (SQLite, `bun:sqlite`; AP-3). Conversations, members, actors, input receipts, people, the first time of each item, and the people's messages of threads (`thread_messages`, 0.6.0). No other message text. |
| `src/sand.ts` | `SandClient`, the Sand API as Agent Plane uses it (sand `docs/agent-host.md`, and the requests of sand `docs/elicitation.md`): `HttpSandClient` and `FakeSand` (with `ask`, `cancelRequest` and `park` for the tests of questions). |
| `src/web.ts` | Serves the web app (`web/dist`), with the security headers. |
| `src/activity.ts` | The agent's work in a turn (tool calls, status, duration) from Sand's transcript, for the web app. |
| `src/runs/` | Typed runs ([runs.md](runs.md)): the API and its OpenAPI document, the engine (sweep, resume, end of a run), the store, the output tools, the policy, the webhooks and the fake agent of the fake Sand. |
| `src/onboard.ts` | `agentplane agent new`: scaffolds an agent and prints the steps that need a person. |
| `src/status.ts`, `src/vendor/platform-status.ts` | The optional status for the platform dashboard (README, "The platform dashboard"). |
| `src/wake.ts` | Wakes Sand and Switchboard (`GET /healthz`) at the start and on a person's activity, and keeps them up while people use Agent Plane. |

## The Orchestra link

An agent definition can name the Orchestra projects that the agent works on (Orchestra
`docs/design/project-agents.md` §3). The block is optional:

```yaml
orchestra:
  projects:
    - project: warehouse-management   # the Orchestra project key, ^[a-z][a-z0-9-]{1,39}$
      lead: lead                      # a conversation persona of this agent: lead threads
      worker: worker                  # a conversation persona of this agent: workers, dispatched items, the agent's runs
```

- At most 50 projects; a project key is there once for each agent. Two agents may name one project.
- An agent with conversation personas names both `lead` and `worker`; each must be one of its conversation personas
  (not a run persona). An agent with no personas leaves both out: its own instructions apply.
- `agentplane check` cannot check that the project exists: the link waits until it does, in either order. The link is
  active only when a project owner also picks the agent in Orchestra.
- Orchestra reads the link with `GET /v1/services/orchestra/projects/{key}/agents` ([api.md](api.md), "Orchestra's
  path"), as its service identity (`AGENTPLANE_ORCHESTRA_APP_ID`).

## Rules in the code

- **Fail closed.** No rule, no access. When the token leaves out the groups (overage), a check by group refuses
  with `groups_overage`. Graph lookup is open decision AP-2.
- **A chat is private to its members.** Members, sponsors and auditors (`AgentPlane.Auditor`) read it. Only members
  write in it, and only while they can invoke the agent. A member adds a person who can invoke the agent and who
  signed in once (Agent Plane knows the groups of a person only from a sign-in). A member removes self; the creator
  removes anyone.
- **A thread is open to the room.** The invokers of its agent read it and write in it.
- **An agent reads only the conversations where it is an actor** (the answers to its own calls).
- **One copy of each record.** The store keeps references to the Sand session. The messages and the agent output
  stay in Sand's transcript, and the messages path reads them from Sand. The default title is not the first message.
- **A message is a Sand item.** A `user_message` is a person's message (the author is the prompt's actor); an
  `assistant_message` is the agent's message. Tool calls, reasoning, to-do lists and notices are not messages. A
  queued prompt has no item yet: it is a person's message with the ID that its item will get (`u_<prompt ID>`).
- **The long poll waits in Agent Plane.** It reads Sand's transcript, and waits for a message that this process
  sends, or for Sand's prompt wait, in steps of at most 2 s. The server's idle time (40 s) is more than the longest
  poll (25 s).
- **The schema changes are additive.** A phase 1 database opens; a private phase 1 conversation becomes a chat whose
  members are its actors, and a team one becomes a thread.
- **A refusal to read looks like a missing record** (404), so that an outsider cannot learn that a private
  conversation exists.
- **A retry is safe.** `clientRequestId` makes a create or an input give the first result. Agent Plane sends Sand a
  request ID made from the caller and the client's ID, so two callers never share one.
- **An A2A edge needs both sides,** and an agent that another agent called cannot call a third one.
- **Sponsors are maintainers,** and they can read private conversations, as auditors can (`AgentPlane.Auditor`).

## Scale to zero

In the POC, Agent Plane scales to zero (0 to 1 replica, HTTP scaling, cooldown 300 s), like Sand and Switchboard.
This is safe because Agent Plane does no work between requests:

- **No background work for chats.** A turn runs on Sand. Agent Plane reads Sand's transcript only when a reader asks
  (`GET .../messages`), from the reader's cursor, so a turn that ends while no replica runs is read on the next
  request. The stored status of a `working` conversation is refreshed from Sand when the list is read.
- **The long poll is a request.** While a person has a conversation open, the poll (at most 25 s) keeps a replica up.
  A hidden tab stops polling, so the app can sleep; when the tab is shown again, it polls at once.
- **The store is local WAL** at `/var/lib/agentplane`. Litestream keeps a copy in private Blob Storage, and a Blob lease selects one writer. Before a handoff or stop, the writer closes its write gate, runs `litestream sync -wait`, records the handover and releases the lease. A refused write gets 503 with `Retry-After`. With `AGENTPLANE_DB_URL` the store is a sqliteless database over Hrana instead (README, "The two stores"): no local file, no lease in the app; a transient failure of the database answers 503 with `Retry-After` too.
- **First start after the move:** if Blob has no replica and `/data/agentplane.db` exists, the writer copies it, checks `PRAGMA integrity_check`, and then replicates it. Keep the share copy until a later start restores from Blob and the data is verified; then delete it by hand. Container Apps keeps one active revision and one replica.
- **What is lost at a stop:** only waiters of long polls (the clients poll again) and the first-seen time of an
  item that no one read while it ran (it becomes the time of the first read, as when no one watches).
- **Runs** move on when they are read and at the sweep, which runs only while a replica is up. A caller that waits
  for a webhook needs a replica up while its runs are active, or reads the run now and then ([runs.md](runs.md),
  "Webhooks").
- The registry is read at the start; `nquandt/agents` publishes it to the share and restarts the revision. At zero
  replicas, the next start reads the new registry.

The wake-up of Sand and Switchboard (README, "Wake-up and keepalive") follows the same model: when Agent Plane
starts, it pings them; while people use it, it keeps them up; when it sleeps, they follow after their cooldown.

## Next phases

| Phase | Agent Plane work |
| --- | --- |
| 1 | Done: store, conversation API, the chat API (phase 1b), `HttpSandClient`. To do: a test against the real Sand agent host |
| 2 | MCP endpoint with one tool for each agent (`<agent>__ask`) for Switchboard; Switchboard rules from the definitions |
| 3 | Teams SDK and M365 Copilot connector |
| 4 | The invoke API for services: done as typed runs ([runs.md](runs.md), platform ADR 0013) |
| 5 | Elevation check, retention, break-glass, embedded chat |
