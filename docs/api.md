# The chat API (Teams semantics)

Status: contract for phase 1b (2026-12-04), with threads where people talk (0.6.0). Typed runs are in
[runs.md](runs.md). The server (`src/api.ts`) and the web app (`web/`) both follow this
page. Change this page first when the contract changes.

Agent Plane follows the chat semantics of Microsoft Teams, so that the Teams SDK connector (phase 3) maps to it
directly. It is not a Teams clone: only the parts that an agent conversation needs.

| Teams | Agent Plane | Visibility | Who reads | Who writes |
| --- | --- | --- | --- | --- |
| 1:1 chat with a bot | a **chat** with one person and one agent | private | the members, sponsors, auditors | the members |
| Group chat with a bot | a **chat** with more people and one agent | private | the members, sponsors, auditors | the members |
| Team | a **room**: the `team` of the registry | - | - | - |
| Channel post (thread) | a **thread** in a room, with one agent | team | the invokers of the agent | the invokers |

Differences from Teams:

- A conversation has exactly one agent. In a chat, each message is input to that agent. In a thread (0.6.0), as in
  a Teams channel, the agent answers only a message that mentions it; the other messages are for the people, and the
  agent reads them with the next mention (see "Threads: the agent answers when mentioned"). An @mention picks the
  agent of a new thread, and the first message of a thread goes to the agent.
- The agent's messages, and the people's messages of a chat, are read from Sand's transcript of the agent's session.
  Agent Plane keeps the text of the people's messages of a thread (0.6.0), and no other message text.
- A room has one channel ("General") in this phase.

## Records

```ts
type Principal = string; // "user:<object ID>" or "agent:<agent id>"

interface Person { principal: Principal; name: string | null }   // name: from the token, when known

interface Conversation {
  id: string;                 // "cnv_..."
  kind: "chat" | "thread";
  agentId: string;
  team: string;               // the agent's team; for a thread, its room
  persona: string | null;     // the chosen persona; none chosen: the agent's first persona (null: it has none)
  visibility: "private" | "team";
  title: string;
  createdBy: Person;
  createdAt: string;          // ISO 8601
  lastActivityAt: string;
  members: Person[];          // chat: the members; thread: []
  actors: Person[];           // the principals that sent a message, first one first
  status: "idle" | "working" | "failed";   // the state of the agent's turn
}

interface Message {
  id: string;                 // stable; from Sand's item (a thread's message with no mention: Agent Plane's `msg_...`)
  seq: number;                // order in the conversation; use as the cursor (a thread's message: can be a decimal)
  at: string;
  author: { kind: "person"; principal: Principal; name: string | null }
        | { kind: "agent"; agentId: string; displayName: string };
  text: string;               // Markdown
  status?: "sending" | "working" | "done" | "failed" | "stopped";  // for a person's message: the state of its turn
  turn?: string;              // the Sand prompt of the turn; a person's message is `u_<turn>`
}

// The state of the agent's turn, for the status line of a conversation.
interface Turn {
  phase: "idle" | "starting" | "working" | "input" | "failed" | "stopped";
  promptId: string | null;    // the open or last prompt (Sand prompt ID)
  error: string | null;       // failed: why, from Sand (at most 2048 characters)
  stoppedBy: Principal | null; // stopped: the member who stopped it
  parked?: true;              // input: Sand stopped the sandbox while the agent waits; the answer starts it again
}

// An open question of the agent (Sand's request of kind "question" or "choice"). No raw HTML of a form.
interface Question {
  id: string;                 // Sand's request ID
  turn: string | null;        // the turn that asks (Message.turn)
  kind: "question" | "choice";
  title: string;
  options: string[];          // the choices of a request with one question
  allowOther: boolean;        // true: a value that is not an option is valid (free text)
  questions: { id: string; header?: string; text: string; options: string[]; multiSelect: boolean;
               defaults?: string[]; optional?: boolean }[];   // empty: one question, the title
  form: { fields: { name: string; label: string; kind: "choice" | "text"; multi: boolean; required: boolean;
                    options?: { value: string; label: string }[]; other: boolean; multiline: boolean;
                    defaults: string[] }[] } | null;          // the agent's HTML form, by field
  createdAt: string;
}

// The agent's work in a turn: a tool call, a sub-agent, a background job or a notice of Sand's transcript.
interface Activity {
  id: string;                 // Sand's item ID; comes again with a higher seq when it changes
  seq: number;
  turn: string | null;        // the turn (Message.turn); null when Sand does not say
  kind: "tool" | "subagent" | "job" | "notice" | "other";
  name: string;               // tool name (for example `github__get_me`), sub-agent, job label; notice: "info" | "error"
  title: string | null;
  status: "running" | "ok" | "error" | "canceled";
  parent: string | null;      // the item that started it (a sub-agent's tool call)
  startedAt: string;          // when Agent Plane first saw the item
  endedAt: string | null;     // when Agent Plane first saw it end
  durationMs: number | null;  // null: not known (Agent Plane did not see it run)
  input: string | null;       // the arguments, as text
  output: string | null;      // a short result
  error: string | null;       // a failed tool: its error, for example "no tool github__get_me"
}
```

An agent's page (`GET /v1/agents/{id}`):

```ts
interface AgentDetail {
  id: string; displayName: string; description: string; team: string;
  visibility: "private" | "team";          // the default visibility of a new conversation
  sponsors: Person[];                       // "user:<object ID>", with the name when the person signed in once
  maintainers: { people: Person[]; groups: { id: string; member: boolean }[] };   // member: the caller is in it
  invoke: { people: Person[]; groups: { id: string; member: boolean }[] };
  personas: { id: string; description: string; default: boolean; instructions: string | null }[];
  instructions: string | null;              // an agent with no persona: the instructions of its sessions
  runPersonas: { id: string; description: string; default: boolean }[];   // docs/runs.md; [] when none
  grants: { upstream: string; maxTier: "read" | "write" | "destructive"; note: string | null; tools: string }[];
  mcp: { servers: Record<string, { gateway: string; tools: string[] }> } | null;  // as a new Sand session gets it
  environments: { name: string; current: boolean; pools: { id: string; description: string | null }[] }[];
}
// access: { invoke: Decision, maintain: Decision, readInstructions: boolean }
```

- `default`: the first persona. A conversation with no persona chosen gets it.
- `instructions`: the text that a Sand session gets (`instructions` of `POST /v1/sessions`): a header and the
  persona's file. Null when `access.readInstructions` is false: only a caller who may invoke or maintain the agent,
  or an auditor, reads it.
- `runPersonas`: the run personas of the agent (docs/runs.md), in registry order; the first is the default. The web
  app's test form uses them. Their schemas: `GET /v1/agents/{id}/personas/{persona}`.
- `tools` of a grant: `<upstream>__*`, the pattern of the session's gateway tools (the same function as `mcp`).
- `current`: the environment of this deployment.
- Not in the answer: the identities of an environment (Entra agent ID, Sand identity, GitHub App, Teams bot), the
  Switchboard profiles, the elevations and the A2A edges.

## Paths

The run API (`/v1/runs`, problem+json errors, services, webhooks with an Entra token for receivers behind Easy
Auth) is in [runs.md](runs.md).

Each path needs a sign-in (Entra, scope `AgentPlane.Use`; or dev headers). An error is
`{ "error": { "code", "message" } }`. A read that is refused is a 404 (`not_found`), so that an outsider cannot learn
that a private conversation exists. A write with a `clientRequestId` that was used before gives the first result
(`created: false`).

| Path | Body / query | Answer |
| --- | --- | --- |
| `GET /config.json` (no sign-in) | | `{ auth: "entra" \| "dev", tenantId?, clientId?, scope?, devPeople? }` |
| `GET /healthz` (no sign-in) | | `{ ok: true }` |
| `GET /v1/version` (no sign-in) | | `{ version, api, requires: { sand: { version, api, questions } }, features }`. `api` is the version of this contract; a breaking change increments it. `questions`: the Sand version that the questions of the agent need. `features`: what this version has, for another product to check before it uses it; `orchestra.projects`: the registry link to Orchestra projects and its path ("Orchestra's path"). |
| `GET /v1/openapi.json` (sign-in optional) | | The OpenAPI 3.1 document of the run API. With a token, also the schemas of each run persona that the caller may invoke ([runs.md](runs.md)). A token that is not valid: `401`. |
| `GET /v1/me` | | `{ principal, name, groups, roles }` |
| `GET /v1/people` | `?q=` | `{ people: Person[] }`: the people who signed in to Agent Plane before |
| `GET /v1/agents` | | the agents that the caller may invoke (phase 0) |
| `GET /v1/directory` | | every agent with `canInvoke` (phase 0) |
| `GET /v1/agents/{id}` | | `{ agent: AgentDetail, access }`: the page of an agent. The callers of the directory see it (every signed-in caller); an unknown agent is a 404. |
| `GET /v1/agents/{id}/access` | | `{ agent, principal, invoke, maintain }`: the caller's decisions, each `{ allow }` or `{ allow: false, reason, message }` |
| `GET /v1/conversations` | `?agent=<id>` | `{ conversations: Conversation[] }`: the chats and threads that the caller may read (phase 1) |
| `GET /v1/chats` | | `{ chats: Conversation[] }`: the chats where the caller is a member, newest activity first |
| `POST /v1/chats` | `{ agentId, content, clientRequestId, members?: Principal[], persona?, title? }` | `201 { conversation, created }` |
| `POST /v1/chats/{id}/members` | `{ principal }` | `{ conversation }`. A member adds; the new member must be able to invoke the agent. |
| `DELETE /v1/chats/{id}/members/{principal}` | | `{ conversation }`. A member removes self; the creator removes anyone. |
| `GET /v1/rooms` | | `{ rooms: { team, agents: AgentSummary[] }[] }`: the teams that have an agent the caller may invoke |
| `GET /v1/rooms/{team}/threads` | | `{ threads: Conversation[] }`, newest activity first |
| `POST /v1/rooms/{team}/threads` | `{ agentId, content, clientRequestId, persona?, title? }` | `201 { conversation, created }` |
| `GET /v1/conversations/{id}` | | `{ conversation }` |
| `GET /v1/conversations/{id}/messages` | `?after=<seq>&wait=<s>` | `{ messages: Message[], activity: Activity[], turn: Turn, questions: Question[], cursor, conversation }`. `wait` (0 to 25) is a long poll: the answer comes at the first new message or at the end. `questions` has all the open questions of the agent (not only the new ones). |
| `GET /v1/conversations/{id}/questions` | | `{ questions: Question[] }`: the open questions of the agent. The readers of the conversation. |
| `POST /v1/conversations/{id}/questions/{question}` | `{ clientRequestId, values?: string[][], fields?: Record<string, string \| string[]> }` | `{ answered, delivered, parked }`: the answer to an open question. The people who can write, as for a message. `400 invalid_answer`: Sand refused the answer (the message has the reason); `409 not_open`: the question is not open any more. |
| `POST /v1/conversations/{id}/messages` | `{ content, clientRequestId }` | `201 { message, created }`. In a thread, a message with no mention of the agent starts no turn: `message` has no `status` and no `turn`. |
| `POST /v1/conversations/{id}/interrupt` | `{ clientRequestId? }` (optional body) | `{ interrupted: true, promptId }`: stop the running turn. The people who can write (a chat's members; in a thread, the people who can invoke the agent). `409 not_working`: no turn runs; `409 not_started`: the prompt waits and its turn has not started. |

The phase 1 paths stay: `POST /v1/agents/{id}/conversations` makes a chat with one member,
`POST /v1/conversations/{id}/inputs` is the same as `POST .../messages`, and `GET .../events` reads Sand's events.

## Orchestra's path

Orchestra lists the agents that a project can use (Orchestra `docs/design/project-agents.md` §3, §7). The registry
names the projects (`orchestra.projects` of an agent definition, [design.md](design.md), "The Orchestra link").

`GET /v1/services/orchestra/projects/{key}/agents`

- Caller: only Orchestra's service identity: an app-only token with the app role `AgentPlane.Invoke` whose app ID is
  `AGENTPLANE_ORCHESTRA_APP_ID`. Another service, a person or an agent: `403 forbidden`. No sign-in: `401`.
- `AGENTPLANE_ORCHESTRA_APP_ID` not set: `404 not_found`, before the sign-in.
- `{key}`: an Orchestra project key (`^[a-z][a-z0-9-]{1,39}$`); another value is `400 invalid`. A key that no agent
  names: `{ items: [] }`. Agent Plane does not know Orchestra's projects: the link waits until the project exists.
- Errors have the shape of this page, `{ "error": { "code", "message" } }`.

```ts
{
  items: {
    id: string;                 // the agent ID
    displayName: string;
    description: string;
    team: string;
    lead: { id: string; instructions: string | null } | null;     // the persona of lead threads
    worker: { id: string; instructions: string | null } | null;   // the persona of workers, dispatches, the agent's runs
    instructions: string | null;   // an agent with no persona: the instructions of its sessions; else null
    mcp: { servers: Record<string, { gateway: string; tools: string[] }> } | null;   // as in AgentDetail
  }[];
}
```

- `lead` and `worker` are null exactly when the agent has no conversation persona; then `instructions` has the
  agent's own instructions. The `instructions` of a persona are those of `AgentDetail` (the header and the persona's
  file).
- The agents come in the order of the registry (by file name). Not in the answer: the identities and environments
  (Entra agent ID, Sand identity, GitHub App, Teams bot, pools), the Switchboard profiles, the access lists, the
  elevations and the A2A edges.

## Questions of the agent

Since 0.11.0, with Sand 0.33.0 or later (Sand E2 and E6, sand `docs/elicitation.md`).

- **The route.** Each Sand session of a chat or a thread sets `questions: { route: "parent" }`: Agent Plane is the
  parent, and the agent has its `ask` tool. A run sets `off`: the agent has no `ask` tool, decides, and says its
  choice (docs/runs.md).
- **An open question.** While a prompt is open, each read of the messages also reads Sand's open requests of the
  session (`GET /v1/sessions/<id>/requests?status=open`) and gives the ones of kind `question` and `choice` as
  `questions`. Then `turn.phase` is `input`, and the conversation stays `working`. A new or a closed question also
  ends a long poll. A chat session has Sand's approval mode `auto`: no permission request comes.
- **The answer.** `POST .../questions/{question}` sends Sand's `POST /v1/sessions/<id>/requests/<request ID>` as the
  agent host, with the person as the actor (`x-sand-actor`), and `resolution: { type: "answer", values, fields }`.
  `values` has one value list for each question, in order. `fields` gives the values by question ID (or number, from
  1), or by field name for a form. Sand checks the answer: each value is an option unless `allowOther` (or the
  field's `other`), and a required question has a value. The people who can write answer: a chat's members, and in a
  thread the people who can invoke the agent. A reader who cannot write (a sponsor, an auditor) sees the question.
- **Canceled.** The agent can cancel its question, and a stop (`POST .../interrupt`) or the end of the turn cancels
  it. Then it is not in `questions`, and an answer is `409 not_open`.
- **Away.** Sand can park a session that only waits for an answer (E8a): its sandbox stops, and the session is
  `paused`. The question stays open: a new read shows it with `turn.parked: true` ("waiting for your answer"). The
  answer is stored (`delivered: false, parked: true`) and starts the sandbox again; the agent goes on.
- **Not used.** Agent Plane does not escalate a question (`.../escalate`): the owner of the session is the agent, not
  a person, so an escalation reaches nobody. The people of the conversation are the ones who answer.
- **An older Sand.** A Sand before 0.33.0 has no list of requests (404): `questions` is empty, and an open question of
  the agent waits until a member stops the turn, as before.

## Threads: the agent answers when mentioned

Since 0.6.0. Several people can talk in a thread; the agent answers only when a person asks it.

- **Mention.** A message mentions the agent when it has `@<agent ID>` or `@<display name>`, in any case (`@lab`,
  `@Lab`, `@sandbox agent`; spaces in a display name can be one or more). The `@` starts a word: `ada@lab.example.com`
  is not a mention. The name ends there: `@labteam`, `@lab-notes` and `@lab.example` are not mentions;
  `@lab.` at the end of a sentence is (`src/mention.ts`).
- **The first message** of a thread (`POST /v1/rooms/{team}/threads`) goes to the agent: a new thread starts with an
  @mention of its agent in the web app.
- **No mention.** Agent Plane stores the message (author, time, text, `clientRequestId`) and sends nothing to Sand:
  no turn starts, `conversation.status` does not change, and the answer's `message` has no `status` and no `turn`. A
  message with no mention while a turn runs is stored too; it goes with the next mention.
- **Mention.** Agent Plane stores the message and sends Sand one prompt: the thread's messages with no mention since
  the last prompt to the agent (each with its author's name, its time and its text), then the message that mentions
  it:

  ```text
  Messages in the thread since your last reply (people talking to each other; you were not mentioned):

  [2026-12-05 10:00 UTC] Ben:
  sample 42 is late again

  [2026-12-05 10:01 UTC] Ada:
  the analyzer is free on Friday

  ---

  Now Ben mentions you and asks (2026-12-05 10:02 UTC):

  @lab can you check the batch?
  ```

  With no earlier message: `Ben asks you (<time>):` and the message. Sand's session keeps the earlier turns, thus the
  agent has the whole thread. A mention while a turn runs is a second prompt in Sand's queue, as in a chat. When Sand
  refuses the prompt (`502 sand`), Agent Plane forgets the message and its earlier messages wait for the next
  mention; a retry with the same `clientRequestId` sends it again.
- **The session's instructions** of a thread end with a note: several people talk in the thread, the agent sees only
  the messages that mention it, and each prompt has the messages since its last reply.
- **The messages of a thread.** The people's messages come from Agent Plane's store, merged in order with the
  agent's messages from Sand's transcript (the transcript item of a mention's prompt, with the earlier messages in
  its text, is not shown). A message that mentions the agent has the ID `u_<Sand prompt ID>`, a `turn` and a
  `status`; a message with no mention has the ID `msg_...`, no `turn` and no `status`. Its `seq` is the last
  transcript seq that Agent Plane knew when the message came, plus a millionth for each stored message after it
  (for example `12.000002`): it sorts after the items before it and before the next item. `after` and `cursor` can
  be such a decimal; Sand is read after the whole part.
- A thread made before 0.6.0 keeps its earlier messages from Sand's transcript; its new messages follow these rules.

## Dev sign-in

With `AGENTPLANE_DEV_AUTH=1`, `/config.json` gives `auth: "dev"` and `devPeople`: a list of people
(`{ principal, name, groups, roles }`) from `AGENTPLANE_DEV_PEOPLE` (a JSON file), so that the web app can switch
between people and test the semantics of a group chat or a private chat, as the Agents Playground does. The web
app sends the headers `x-agentplane-principal`, `x-agentplane-name`, `x-agentplane-groups` and
`x-agentplane-roles`.

## Details of the server

These details add to the contract above. They do not change it.

- **Messages by ID.** A message can come again with the same `id` and a higher `seq`: a prompt in Sand's queue comes
  first with the seq of the cursor and status `working`, and again when its turn starts. The client puts each message
  in its list by `id`, and sorts by `seq`. The message in the answer to `POST .../messages` has the same `id`
  (`u_<Sand prompt ID>`) as the message that the transcript gives later.
- **Status.** The `status` of a person's message is the state when the answer was made. A message does not come
  again when only its status changes: when `conversation.status` is `idle`, the turns of the earlier messages ended
  (`failed`: the last turn failed). The server does not use `sending`; the client can use it before the POST answers.
- **Cursor.** `cursor` is a number: the last `seq` of the transcript that the server read (not less than the `seq`
  of each message in the answer, and never less than `after`; in a thread it can be a decimal). Send it as `after`
  in the next poll.
- **Long poll.** The answer comes at once when there is a message with seq > `after`. Else it comes at the first
  change: a new message, or a change of `conversation.status` (for example `working` to `idle` or `failed`). Else it
  comes after `wait` seconds with `messages: []` (queued prompts can be in it again).
- **Activity.** `activity` is the agent's work with seq > `after`, for the same readers as the messages. The client
  puts each entry in its list by `id` (a higher `seq` replaces it) and shows the entries of a turn after the person's
  message `u_<turn>`. From Sand's items: `tool_call` is `tool` (Sand's `completed`, `failed`, `canceled` are `ok`,
  `error`, `canceled`; the `detail` gives `input` and `output`: a shell call its command and output, a read its
  path, an edit its path and diff, an MCP call its arguments and result), `subagent` is `subagent`,
  `background_job` is `job`, `notice` is `notice`. Messages, `reasoning`, `todo` and `compaction` are not in it. A
  kind that Agent Plane does not know is `other`, with the kind as `name` and no values. Each of `input`, `output`
  and `error` is at most 2048 characters; a longer value is cut and ends with "… (N more characters)". Sand's items
  have no times: Agent Plane keeps the time when it first saw an item and when it first saw it end (no text).
  A new or changed entry also ends a long poll.
- **Turn.** `turn.phase` is `starting` while a prompt is open and Sand's session is not running yet (`starting`,
  `moving` or `paused`: the sandbox starts) or no prompt has started; `working` while the agent works on a prompt;
  `failed` with Sand's `failure.error` (Sand redacts it) when the last prompt failed; `stopped` when a member stopped
  the last prompt; else `idle`. `input` while a prompt is open and the agent waits for the answer to its question
  ("Questions of the agent"). A change of the phase also ends a long poll.
- **Stop.** `POST .../interrupt` calls Sand's `POST /v1/sessions/<id>/interrupt` as the agent host, with the member
  as the actor (`x-sand-actor`), as a message does. Sand sends `turn.interrupt` to the harness; the prompt ends as
  canceled, its running tools as `canceled`, and the conversation is `idle` again (not `failed`). Agent Plane records
  who stopped which prompt (no text): the person's message of that turn has status `stopped`. The work of an
  interrupted tool can be incomplete. A new message starts a new turn.
- **Retries.** A write with a `clientRequestId` that was used before answers `200` (not `201`) with `created: false`.
  A `clientRequestId` that made a chat cannot make a thread (409 `conflict`).
- **Errors.** `403 member_cannot_invoke`: the person cannot invoke the agent, or never signed in (Agent Plane knows
  the groups of a person from a sign-in only). `403 not_member`: a reader of a chat that is not a member (a sponsor or
  an auditor) tries to write or to change the members. `403 not_allowed`: a member that is not the creator removes
  another member. `400 wrong_room`: the agent of a new thread is in another room. `502 sand`: Sand refused the call.
- **More fields.** `Conversation.environment` is the environment of the agent definition.
- **AgentSummary.** An agent in `/v1/rooms` has the same shape as an item of `GET /v1/agents`:
  `{ id, displayName, description, team, visibility, personas: { id, description }[] }`.
- **Phase 1 path.** `POST /v1/agents/{id}/conversations` makes a chat, or a thread when the body has
  `visibility: "team"`. `POST .../inputs` answers `{ input, message, created }` (in a thread, `input` is null for a
  message with no mention).
- **Dev name.** `x-agentplane-name` can be percent-encoded (URL encoding) when the name is not printable ASCII; the
  server decodes it.
