# Typed runs

A run is an agent runtime with a restricted input and a restricted output (nquandt/platform ADR 0013). A service or
a person sends input that matches a run persona's input schema; the agent does the work in a Sand session with the
agent's identity; Agent Plane checks the output against the persona's output schema and keeps it.

What is built (build steps a and b of the ADR's amendments):

- Run personas with input and output schemas, in the registry.
- `POST /v1/runs`, `GET /v1/runs/{id}` (`?wait=`), cancel, artifacts (always 404), problem+json errors.
- The input check.
- Output tools (amendment 6): a setter for each output field and `get_outputs`, a check at each turn end, at most
  `limits.hints` hints with no progress, and partial outputs on the run in every state. Without the Sand gateway
  entry, the agent's last message is the output (amendment 3), with the same hints.
- Services, with the app role `AgentPlane.Invoke`.
- Webhooks (amendment 7) with an Entra token on each try, resume and stale runs (amendment 8), `expiresAt`.
- Footing's conformance suite of the Agent Run API, in CI ("Conformance" below).

- Capabilities (`git`, `pullRequest`) sent to Sand as each run's session policy (R-15), and the output tools
  through Sand's host relay (R-12).
- Runs for a person (R-7, platform ADR 0015 gaps 3 and 4): `identity.mode: "on-behalf-of"`, with the person's
  logins in Sand, the run's repository list (S7) and a private run ("A run for a person" below).

- The test form in the web app ("The test form" below).

## A run persona

In `agents/<id>.yaml`, next to the conversation `personas`. The first run persona is the default. The IDs of
conversation personas and run personas are one namespace.

```yaml
invoke:
  groups: ["<group ID>"]         # people who may run it (and test it in the web app)
  services: ["<app ID>"]         # services with the app role AgentPlane.Invoke
runPersonas:
  - id: reader
    description: Judge. Grades a repository against a rule pack. Reads only.
    input: reader/input.schema.json      # required: a JSON Schema of the input (an object)
    output: reader/output.schema.json    # required: a JSON Schema of the output (an object with properties)
    instructions: reader/preamble.md     # optional: the task, reviewed with the persona
    skills: [skills/grading/SKILL.md]    # optional: more instruction files
    tools: { shell: true, web: false, mcp: [github] }
    limits: { timeoutSeconds: 600, maxTurns: 60, hints: 3 }   # hints: default 3, at most 10
    model: github-copilot/gpt-5-mini     # optional; else AGENTPLANE_SAND_MODEL, else Sand's default
    models: [github-copilot/claude-sonnet-4.5]   # optional: more models that a caller may ask for
```

Each path is relative to `agents/<id>/` and must stay inside it. `agentplane check`:

- the files exist; the schemas are JSON, at most 64 KiB, in the subset below; the input schema has `type: object`;
- the output schema is in the portable subset (R-13): `type: object`, `additionalProperties: false`, at least one
  property, and each property name is a letter, then letters, digits or `_` (at most 60), since it is part of a tool
  name (`set_<name>`);
- `tools.mcp` names only upstreams of the agent's `grants` (a persona can only narrow the agent);
- `shell: false` or `web: false` gives a warning: Sand has no tool profile yet (S4), so they are instructions only;
- the session instructions (header, tools, preamble, skills, the output rule) are at most 32 KiB.

`tools.mcp` is enforced by Sand, not just described in the session instructions: Agent Plane sets `enforce: true` on the gateway entry and passes only the selected `<upstream>__*` patterns. Sand applies that allowlist to all gateway calls, including the `call_tool` meta-tool; calls outside it are refused. For a persona with MCP upstreams, Agent Plane checks that Sand's `GET /v1/version` lists `mcp-tool-enforcement` before accepting the run; if absent, it returns `unsupported_feature`. Runs without `tools.mcp` need no such feature. Default: none.

`repositories` (optional) is the repository list of a run for a person (R-7, below):

```yaml
    repositories:
      input: [repoUrl, rulePackRepo]   # top-level string fields of the input that hold a repository URL or key
      fixed: [acme/shared-config]      # keys that every run of the persona gets
```

`agentplane check` refuses a `fixed` entry that is not a repository key (`owner/name`,
`dev.azure.com/<org>/<project>/<repo>`, `<host>/<path>`), an `input` entry that is not a string property of the input
schema, and more than 20 in all.

### Schemas

A subset of JSON Schema, the same as Footing's contract (`src/runs/json-schema.ts`): `type`, `enum`, `const`,
`properties`, `required`, `additionalProperties` (true or false), `items`, `minItems`, `maxItems`, `minLength`,
`maxLength`, `minimum`, `maximum`, `title`, `description`, `$schema`. No `$ref` (so no recursion), `oneOf`,
`pattern` or `format`. Agent Plane checks values itself; the subset keeps the setters' parameters usable on every
harness and model.

## Output tools

The agent sets its output with tools (platform ADR 0013 amendment 6, after the research note
`docs/research/typed-agent-runs.md`):

- `set_<field>` for each top-level property of the output schema. Its parameter is `{ "value": <the property's
  schema> }`. It checks the value against its part of the schema and answers `set <field>. still missing: …` or
  `set failed: /<field>: … Fix the value and call set_<field> again.` (an MCP tool error). Setting a field again
  replaces it. A set that fails keeps the earlier value and records the problems.
- `get_outputs`: the outputs that are set, the required ones still missing, and the last problems of each.
- No submit tool: the end of a turn is the check point. Agent Plane then checks the whole object too (rules that
  cross fields). Complete and valid: `succeeded`, with `result.output`. Else a hint prompt that names the missing
  fields and the problems.
- A hint counts only when no new valid field was set after it. At `limits.hints` counted hints (default 3) the run
  is `failed`: `no_output` when nothing is set, else `output_invalid`. The partial outputs stay on the run.

The run gives `outputs`, `missing` and `invalid` in every state, also `failed`.

**How the tools reach the session.** Agent Plane serves them as an MCP server (streamable HTTP, JSON answers) at
`/v1/run-tools/mcp`, and Sand reaches it through the relay of Agent Plane's own agent-host entry (R-12; sand
`docs/agent-host.md` section 14). Only the sandboxes of that host reach it, and only a session
whose create call names it. The deployment needs (configuration only; an owner does it):

1. In Sand's `SAND_SERVICES`, Agent Plane's agent-host entry gets a relay:
   `{ "appId": "<Agent Plane app>", "name": "agentplane", "modes": ["agent-host"], "agentHost": { "identities": ["*"] },
   "relay": { "url": "https://<Agent Plane host>/v1/run-tools", "audience": "api://<AGENTPLANE_CLIENT_ID>", "mcp": true } }`.
   The relay name is not also a name in `SAND_GATEWAYS`: drop the old `agentplane-runs` gateway entry.
2. The app role `AgentPlane.Invoke` assigned to Sand's managed identity (below), so that its token signs in.
3. On Agent Plane: `AGENTPLANE_RUN_TOOLS_GATEWAY=agentplane` (the host's service name in `SAND_SERVICES`) and
   `AGENTPLANE_RUN_TOOLS_CALLER=service:<app ID of Sand's managed identity>`.

Then each run session gets `mcp.servers["agentplane"] = { gateway: "agentplane", tools: ["*"] }`; a conversation
with an agent does not. Agent Plane takes calls only from that caller, finds the run from `x-sand-session` (Sand sets
it; a sandbox cannot), and checks `x-sand-principal`, the owner of the sandbox that Sand's relay names: it must be the
run's owner (`agent:<identity>`, or `user:<object ID>` for a run for a person). A call without it is refused. So a
session can set only its own run's outputs. Without the two settings the agent gives its output as its last message
(one JSON object), which Agent Plane reads into the same outputs.

## Capabilities and the session policy

Named levers on the agent and on each run persona (platform ADR 0013, "Capabilities"), enforced by Sand (R-15; sand
`docs/git.md`, "The policy of a session"):

```yaml
capabilities: { git: push-branch, pullRequest: draft }   # on the agent: the most that a persona may have
runPersonas:
  - id: reader
    capabilities: { git: read, pullRequest: none }       # the default of both levels
  - id: author
    capabilities: { git: push-branch, pullRequest: draft }
```

| Lever | Values | Default |
| --- | --- | --- |
| `git` | `none`, `read`, `push-branch` | `read` |
| `pullRequest` | `none`, `draft`, `open` | `none` |

The levels, from the strongest; each only narrows (platform ADR 0015, decision 4): (1) the platform guard, (2) the
credential (the Git policy of the agent's Sand identity, or the person's own Git login) and (3) the person's grant are
Sand's, and Sand applies them on top of the session's policy; (4) the agent's `capabilities`; (5) the persona's
`capabilities` and `repositories`; (6) the repositories that the run's input names. Agent Plane narrows 4 to 6 and
sends the result as `policy` with every run's session create, never omitting it:

| Capability of the run | `policy` |
| --- | --- |
| `git: none` | `git: "none"` (Agent Plane sends no `repos`) |
| `git: read` | `git: "read"` |
| `git: push-branch` | `git: "push-branch"`, `branchPrefix: "agent/<agent>/"` |
| `pullRequest` | the same value |
| A run for a person | `repositories`: the run's repository list (Sand S7); not sent for an agent's run |

A persona with `pullRequest: none` gets no MCP server with pull-request tools at all (`github`, `azure-devops`,
`ado`, `gitlab`, `bitbucket`): Sand refuses pull-request tools by known names only. `agentplane check` refuses a
persona that is more than its agent, and a persona with `pullRequest: none` that names such an upstream in
`tools.mcp`; it warns when `pullRequest` is set without `git: push-branch`.

### One identity for an agent and a service

A sandbox can get tokens of its agent identity for other audiences (Sand's identity token path). If the agent
identity is also a service in an invoke list (one managed identity for both), a sandbox
of that agent could call `POST /v1/runs` as the service: a read-only `reader` could start an `author` run.

Agent Plane cannot tell such a token from the service's own: both are app-only Entra tokens of the same app ID with
the same roles, and Sand adds no claim to them. So the rule is in the registry: `agentplane check` refuses an
agent whose `environments.<env>.entraAgentId` is in any agent's `invoke.services`, unless the environment sets
`sandDeniesAgentPlaneAudience: true`. Set it only once Sand refuses that identity a token for Agent Plane's
audience (Sand's audience deny list of the identity). The better fix is a separate identity for production.

## A run for a person (R-7)

A Footing Draft is the engineer's work: it runs with the engineer's logins, on their repositories, and only they and
Footing read it (platform ADR 0015; sand `docs/agent-host.md` section 15). The caller asks for it with
`identity: { "mode": "on-behalf-of", "subject": "<object ID>" }` (also `user:<object ID>`). `GET /v1/agents` lists the
feature `identity.on-behalf-of`.

- **Who may ask.** A caller in the agent's invoke list. A service names any person: Sand checks that the person
  granted that service. A person names only themselves (`forbidden` else); an agent cannot.
- **Sand.** Every call of the run (the create, prompts, reads, wait, interrupt, the archive and
  `DELETE /v1/sandboxes/<id>`) sends `x-sand-on-behalf-of: <object ID>` and no `x-sand-owner`, and
  `x-via: service:<app ID of the caller>` (none when a person called Agent Plane itself: Agent Plane is then the
  origin). The session, its sandbox and its usage are the person's; the agent's logins are never used.
- **The actor** (`x-sand-actor`): `requestedBy` when the caller sent it, else the person. The same rule holds for an
  agent's run from a service: `requestedBy` is the actor, else the agent; the service is in `x-via`.
- **The repository list** (S7): the persona's `repositories` (fixed keys and input fields), as Sand's keys. Sand
  refuses a person's session without it, so Agent Plane refuses the run first: `400 invalid_request` when the persona
  and the input give none (a persona with `git: none` gets an empty list), `400 invalid_input` when a named field is
  not a repository URL or key, or the list has more than 20.
- **Private.** Only the caller who made the run and the person read it and cancel it. Not the agent's sponsors and
  not the auditors (others get 404).
- **Sand's refusals** fail the run with a code that says what to do:

| `error.code` | Sand | What to do |
| --- | --- | --- |
| `grant_required` | `403`: the person has no grant of the origin that holds (never granted, revoked, ended); also when the person revokes it during the run | The person grants the calling service in Sand (Settings → Services, or `sand services grant <app ID>`), and the caller starts the run again. |
| `login_required` | `409`: no valid model login, or no Git login for a host of the repositories | The person signs in to Sand (`sand login github-copilot`, `sand login github`). |
| `policy_required` | `400`: no `policy.git` or `policy.repositories` | A bug or an old Agent Plane: not retryable. |
| `forbidden` | `403`: the host has no mode `app`, the origin is not a service with the mode `app`, the person is not admitted or never signed in | The operator fixes Sand's `SAND_SERVICES`; the person signs in to Sand once. Not retryable. |

**Sand's setting** (an owner does it): Agent Plane's host entry in `SAND_SERVICES` has the modes
`["agent-host", "app"]` (deploy profile `"mode": ["agent-host", "app"]`), and the origin service (Footing) has its own
entry with the mode `app` that the person grants. An entry with only `agent-host` refuses every person's run with
`forbidden`. It needs Sand 0.33.0 or later (R-7); an agent's run works with older Sand as before.

## The API

Errors of the run paths are RFC 9457 `application/problem+json`: `{ type, title, status, detail, code, errors? }`.

| Code | Status | When |
| --- | --- | --- |
| `invalid_request` | 400 | No `Idempotency-Key`, a body that is not valid, `prompt` (send `input`), an unknown persona, `wait` > 25, a `callback.url` whose host is not registered for the caller. |
| `invalid_input` | 400 | The input does not match the persona's input schema. `errors` lists each problem. |
| `unknown_agent` | 400 | No such agent, the agent has no run personas, or no environment of this deployment. |
| `unsupported_feature` | 400 | `skills`, `output`, `workspace`, `connections`, `mcpServers`, an `identity.mode` other than `service` or `on-behalf-of`, or Sand lacks `mcp-tool-enforcement` for a persona with `tools.mcp`. |
| `model_not_allowed` | 400 | `model` is not the persona's `model` or in its `models`. |
| `unauthorized` | 401 | No sign-in. |
| `forbidden` | 403 | The caller is not in the agent's invoke list; a person names another person in `identity.subject`. |
| `not_found` | 404 | No such run, or the caller may not read it. Every artifact. |
| `idempotency_conflict` | 409 | The same `Idempotency-Key` with another request. |
| `invalid_answer` | 400 | Sand refused the answer (for example, a value that is not an option). |
| `not_open` | 409 | The question is not open: answered, canceled by the agent, the turn ended, or the run takes no answers. |
| `unavailable` | 503 | Sand did not answer. |

### `POST /v1/runs`

Header `Idempotency-Key` (required, for each caller). Body:

```json
{
  "agent": "footing",
  "persona": "reader",
  "input": { "rulePackId": "baseline", "repoUrl": "https://github.com/acme/widgets" },
  "requestedBy": "user:<object ID>",
  "correlationId": "job-81",
  "metadata": { "scenario": "nightly" },
  "model": { "provider": "github-copilot", "name": "gpt-5-mini" },
  "limits": { "timeoutSeconds": 300, "maxTurns": 40 },
  "callback": { "url": "https://hooks.footing.example/agentplane" }
}
```

`202` with the run, `Location: /v1/runs/{id}` and `Retry-After`. The same key and the same request: `200` with the
first run. `limits` can only be lower than the persona's.

### `GET /v1/runs/{id}`

The run. `?wait=<seconds>` (at most 25) waits for the end. `Retry-After` while the run is not finished.

```json
{
  "id": "run_…", "agent": "footing", "persona": "reader", "status": "succeeded",
  "correlationId": "job-81", "identity": { "mode": "service" }, "metadata": { "scenario": "nightly" },
  "input": { "rulePackId": "baseline", "repoUrl": "https://github.com/acme/widgets" },
  "limits": { "timeoutSeconds": 300, "maxTurns": 40 },
  "createdAt": "…", "startedAt": "…", "finishedAt": "…", "deadlineAt": "…", "updatedAt": "…", "expiresAt": "…",
  "callback": { "url": "https://hooks.footing.example/agentplane" }, "resumes": 0,
  "outputs": { "commit": "…", "results": [], "summary": "…" }, "missing": [], "invalid": [],
  "result": { "output": { "commit": "…", "results": [], "summary": "…" }, "text": "…", "artifacts": [] },
  "error": null,
  "session": { "id": "…", "url": "https://sand.example.com/s/…" }
}
```

`session`: the run's Sand session, null before Agent Plane makes it. `url` is a link to the session in Sand's web
app, from `AGENTPLANE_SAND_WEB_URL` (`<that URL>/s/<session ID>`); null when it is not set. The session of a service
run is the agent's: Sand may not show it to a person.

Statuses: `queued`, `running`, `resuming`, `succeeded`, `failed`, `cancelled`, `timed_out`. `error.code` of a run:
`no_output`, `output_invalid`, `provider_error`, `timeout`, `cancelled`, `unanswered`, `internal`; for a run for a person also
`grant_required`, `login_required`, `policy_required` and `forbidden` (above). `retryable` is false for `cancelled`,
`policy_required` and `forbidden`.

`expiresAt`: the run is kept at least until then, 7 days after its end (`AGENTPLANE_RUN_RETENTION_DAYS`, at least
7); `null` while it is active. Nothing deletes runs yet: the date is the promise to the caller (R-4).

Who can read a run: the caller who made it, the agent's sponsors, and the auditors (`AgentPlane.Auditor`). A run for
a person: the caller who made it and the person only. Others get 404.

### Questions

A run can ask its person (feature `questions.owner`). Send `"questions": { "route": "owner" }` with
`identity.mode: on-behalf-of` or `requestedBy`; else the request is `invalid_request`. The default is `off`: the
agent has no ask tool, and it decides and reports.

1. Agent Plane makes the Sand session with the question route `parent`. Agent Plane is the parent of the questions.
2. When the agent asks, the run stays `running` and shows `questions.waiting`: `since` and the open questions
   (`id`, `kind`, `title`, `options`, `allowOther`, `questions`, `form`). A webhook goes out for the change.
3. While the run waits, the deadline and the inactivity check stop. Sand gets no time limit for such a run (only
   `maxTurns`); Agent Plane enforces the time.
4. The run's person, or the caller that made the run (an app that shows the question to the person), sends
   `POST /v1/runs/{id}/questions/{question}` with `{ clientRequestId, values }` or `{ clientRequestId, fields }`.
   Agent Plane sends the answer to Sand with the person as the actor. The first answer wins; a second gets
   `not_open`. The answer gives `200` with the run.
5. When no question is open, the deadline moves on by the time waited and the same turn goes on.
6. After 7 days with no answer, the run fails with the code `unanswered` (retryable).

`GET /v1/runs/{id}/questions` reads the open questions from Sand directly.

### `POST /v1/runs/{id}/cancel`

`202` with the run. Idempotent. A run that ended stays as it ended.

### Other paths

- `GET /v1/runs/{id}/artifacts/{name}`: always 404 in this version (Sand S6; the agent pushes a branch instead).
- `GET /v1/agents`: each agent's `personas` have `kind` (`conversation` or `run`); the default run persona has
  `default: true`. An agent with run personas has `features`, `limits` and `defaultModel`. A service sees only the
  agents with run personas whose invoke list names it.
- `GET /v1/agents/{id}/personas/{persona}`: a run persona with `inputSchema` and `outputSchema`.
- `GET /v1/openapi.json`: the OpenAPI 3.1 document of these paths (contract item A5). With no token, the document has
  the paths and the shared shapes only. With a token, it also has each run persona that the caller may invoke (the
  same check as `GET /v1/agents`), from the registry at the time of the request: the components
  `<agent>.<persona>.Input` and `<agent>.<persona>.Output` (the persona's schemas, unchanged) and
  `<agent>.<persona>.RunRequest` (the body of `POST /v1/runs` for this persona), and one path item
  `/v1/agents/<agent>/personas/<persona>` with the persona's description. A token that is not valid gets `401`.

## The test form

An agent's page in the web app (`/agents/<id>`) has the card "Test a run" when the agent has run personas
(`runPersonas` of the agent detail, docs/api.md). Only a caller who may invoke the agent can use it. For each run
persona the form:

1. Reads `GET /v1/agents/{id}/personas/{persona}` and makes a field for each property of the input schema: text,
   number, integer, check box, a list for an `enum`, and a list of values (one on each line) for an array of
   primitive values. It marks the required fields and shows each description and default. For other shapes (nested
   objects, arrays of objects, more than one type, no schema) it shows a JSON editor and says why. The button "Edit as
   JSON" always gives the JSON editor.
2. Checks the input against the input schema before it sends it (the same check as the server).
3. Starts the run with `POST /v1/runs`, as the signed-in person, with a new `Idempotency-Key` and
   `metadata: { "source": "web-test-form" }`. "Run as my work" sends `identity: { "mode": "on-behalf-of" }` with the
   person as the subject: the persona must have `repositories` ("A run for a person"). A refusal (problem+json) shows
   its title, the problems and a next step.
4. Reads `GET /v1/runs/{id}?wait=20` until the run ends, and shows the status, the outputs so far, the output checked
   against the output schema, the error with a next step, `usage` when the run has it, and the Sand session (a link
   when `session.url` is set). "Cancel the run" sends `POST /v1/runs/{id}/cancel`.

The run is real: it uses a Sand session, the agent's (or the person's) inference and can push branches that the
persona allows.

## Webhooks

Polling is the base; a webhook only says "read the run now". With `callback.url`, each change of status (and each
change of the open questions of a run that waits for its person) sends a
POST in the shape of [Standard Webhooks](https://www.standardwebhooks.com/), with an Entra token:

- Body `{ "id": "run_…", "status": "succeeded", "updatedAt": "…" }`. No outputs: read the run (`GET`) for them.
- `Authorization: Bearer <token>`: an app-only Entra token of Agent Plane's managed identity for the caller's
  registered `audience` (scope `<audience>/.default`). A new token is asked for on each try (cached until 5 minutes
  before it ends). No token (the identity endpoint fails) is a failed try on the same schedule; the log and
  `lastError` say why, never with a token.
- Headers `webhook-id` (the same on each retry; dedupe on it) and `webhook-timestamp` (Unix seconds). With a secret
  (`secretEnv`), also `webhook-signature`: `v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">` with the caller's
  secret (the base64 after `whsec_`): a second check. Reject a timestamp more than 5 minutes off.
- Any 2xx is delivered. Else retries after 5 s, 5 min, 30 min, 2 h, 5 h, 10 h and 10 h (8 tries), then given up.
  Redirects are not followed (a 3xx is a failed try), so the token goes to the registered URL only.
- Only registered hosts (no SSRF): `callback.url` must be `https`, port 443, no user or password, and its host must
  be in the caller's list. The host is checked again before each try, before the token is asked for: a token never
  goes to a host that is not registered for that caller.

The setting: `AGENTPLANE_WEBHOOKS` is JSON:

```json
[
  {
    "caller": "service:<app ID of the caller>",
    "hosts": ["hooks.footing.example"],
    "audience": "api://<app ID of the receiver>",
    "secretEnv": "AGENTPLANE_WEBHOOK_SECRET_FOOTING"
  }
]
```

`audience` is required: the app ID URI of the receiver's Entra app (the app of its Easy Auth), without
`/.default`. `secretEnv` is optional: the named variable holds the secret (`whsec_` and base64 of at least 24 bytes;
a Key Vault reference in Azure), and the owner gives the caller the same secret. Without the setting, a `callback`
is refused with `invalid_request`. A user-assigned identity is named by `AZURE_CLIENT_ID`. In a deployment, the deploy
profile's field `webhooks` sets it, and the deploy gives each secret that a `secretEnv` names to the app as a container
app secret (README, "A deploy by hand").

### A receiver behind Easy Auth

The receiver keeps its ingress closed to anonymous calls and does not exclude the hook path: Easy Auth checks the
bearer token like any other.

1. **App role.** In the receiver's app registration, add an application app role, for example `Footing.Webhook`
   (allowed member types: Applications). Assign it to Agent Plane's managed identity (its service principal, by
   object ID): `POST https://graph.microsoft.com/v1.0/servicePrincipals/<Agent Plane MI object ID>/appRoleAssignments`
   with `{ "principalId": "<Agent Plane MI object ID>", "resourceId": "<receiver's service principal object ID>",
   "appRoleId": "<the role's ID>" }`. A token then carries `roles: ["Footing.Webhook"]`.
2. **Easy Auth.** In `authsettingsV2`, `identityProviders.azureActiveDirectory.validation`:
   - `allowedAudiences`: the receiver's `api://<app ID>` (the `audience` of `AGENTPLANE_WEBHOOKS`).
   - `defaultAuthorizationPolicy.allowedApplications`: Agent Plane's managed identity's client ID (with any other
     callers the receiver has).
   - `jwtClaimChecks` may stay empty. The unauthenticated action can stay "redirect to the login page" (302): a call
     with a valid bearer token passes and never sees it. Agent Plane does not follow a redirect, so a 302 is a failed
     try (a wrong audience or a missing assignment), and shows as `the callback answered 302` in `lastError`.
3. **Check again in code.** Easy Auth passes the caller in `X-MS-CLIENT-PRINCIPAL` (base64 JSON with `claims`). The
   hook handler decodes it and checks that `appid` (v1 tokens) or `azp` (v2 tokens) is Agent Plane's managed
   identity's client ID, and that `roles` has the receiver's role (`Footing.Webhook`). It refuses anything else with
   403, so a setting change in Easy Auth alone cannot open the hook. With a secret, it also checks the signature.
4. **Then** it dedupes on `webhook-id` and reads the run with its own token (`GET /v1/runs/{id}`).

Webhooks go out from the sweep (below). A replica that scaled to zero sends nothing: a caller that only takes
webhooks needs Agent Plane at one replica at least while its runs are active, or reads the run now and then.

## The life of a run

A run moves on when it is read (`GET`, `?wait=`, cancel) and at each sweep: every `AGENTPLANE_RUN_SWEEP_SECONDS`
(default 15; 0 turns it off) while a replica is up, Agent Plane moves on each active run and sends the webhooks that
are due.

1. `queued`: the row is stored. Agent Plane makes a Sand session (a new sandbox, the agent's identity, the labels
   `agentplane.agent`, `agentplane.kind=run`, `agentplane.persona`, `agentplane.run`, `agentplane.correlation-id`,
   `agentplane.meta.<key>`; `questions: { route: "off" }`: the agent has no `ask` tool, decides, and says its choice)
   and sends the prompt: the input as JSON. Each call has a stable `clientRequestId`, so a
   crash between the steps is mended at the next read. When Sand is down (5xx, 429) the run stays `queued`.
2. `running`: the agent sets its outputs (above). At the end of each turn Agent Plane checks them: complete is
   `succeeded`; else a hint, until the cap; then `failed` with `no_output` or `output_invalid`. Without output tools,
   the last assistant message of the turn (one JSON object; a code fence is allowed) is read into the outputs first.
3. `resuming` (ADR 0013 amendment 8): a failed turn (`timed_out` when Sand says `deadline` or `turn_limit`), a turn
   that someone else stopped, a Sand session that is gone (a lost sandbox), or a session with no activity for
   `AGENTPLANE_RUN_INACTIVITY_SECONDS` (default 300) is resumed. Sand's event cursor is the heartbeat; an output
   tool call counts too. A resume sends a prompt with the input, the outputs that are set (they stay) and the
   missing ones: in the same session, or in a new one (new sandbox) when the session is gone. At most 2 resumes;
   then `failed` with the code of the last error (`provider_error`, `internal`). The deadline does not move.
   Work the agent did can happen again after a resume (at least once): pushing the same branch and opening a pull
   request for it are idempotent. The caller's own rule (no change after the deadline and 10 minutes) is the
   backstop for a run that Agent Plane cannot move on.
4. The deadline (`createdAt` + `timeoutSeconds`) is checked at each read: after it the run is `timed_out` (`timeout`)
   and the turn is stopped. With `AGENTPLANE_SAND_SESSION_LIMITS=1` (Sand S5, sand 0.23.0 and later) Sand gets
   `limits` too and stops the turn by itself, also when nobody reads the run.
5. At the end Agent Plane archives the Sand session (best effort) and deletes the run's sandbox (below).

### The end of a run

A run's sandbox is for that run only. When the run reaches a final status (`succeeded`, `failed`, `cancelled`,
`timed_out`):

1. Agent Plane stores the run first: its status, its outputs and its error. The delete never comes before them.
2. It archives the Sand session (best effort), then deletes the sandbox: `DELETE /v1/sandboxes/<sandbox ID>`
   (sand `docs/service-callers.md`) with the run's owner headers (`x-sand-owner: agent:<identity>`, or
   `x-sand-on-behalf-of` for a person's run, and `x-via`) and the run's actor as `x-sand-actor`. Sand removes the cloud sandbox,
   revokes its tokens and removes its record. Sand's 404 (the sandbox is gone already) counts as done.
3. The run's record has `sandboxCleanup`: `pending`, then `deleted`; `failed` when the delete failed (with the error
   and the number of tries); `kept` with `AGENTPLANE_RUN_SANDBOX_CLEANUP=keep`. The API's view of the run does not
   show it, and a failed delete never changes the run's status.
4. A failed delete, or one that a restart cut off, is tried again at each sweep, 5 tries in all. After the last one
   the sandbox stays until Sand's idle stop (it is stopped, not deleted), and the log says so.

A run that can still resume (`queued`, `running`, `resuming`) keeps its sandbox: the resume in the same session
needs it. Only the end deletes. When the session is gone and the run resumes in a new session, the old sandbox is
not deleted (Sand lost it, or it is gone). `AGENTPLANE_RUN_SANDBOX_CLEANUP=keep` keeps the sandbox of each run for
debugging; the session is still archived. Chat sessions are not runs: this does not touch them.

## Services (Entra)

A service calls with an app-only token for Agent Plane's API with the app role `AgentPlane.Invoke`. The caller is
`service:<app ID>` (`azp`, or `appid` in a v1 token). The agent's `invoke.services` names the app ID. A service can
only list the agents, read a run persona and use the run API; other paths answer 403 `service_not_allowed`.

The Entra change (not made by this code; an owner does it):

1. On the app registration of Agent Plane's API, add an app role: display name `AgentPlane.Invoke`, value
   `AgentPlane.Invoke`, allowed member types **Applications**, description "Start and read runs of the agents whose
   invoke list names this service".
2. Assign the role to the service's managed identity (or service principal):
   `az rest --method POST --uri https://graph.microsoft.com/v1.0/servicePrincipals/<service SP object ID>/appRoleAssignments --body '{"principalId":"<service SP object ID>","resourceId":"<Agent Plane API SP object ID>","appRoleId":"<role ID>"}'`.
3. The service gets a token for `api://<AGENTPLANE_CLIENT_ID>/.default`.
4. For the output tools: assign the same role to Sand's managed identity too. Agent Plane takes output tool calls
   only from `AGENTPLANE_RUN_TOOLS_CALLER`, and Sand is in no agent's invoke list, so it cannot start runs.

With dev sign-in: `x-agentplane-principal: service:<app ID>` and `x-agentplane-roles: AgentPlane.Invoke`.

## Inference

A run uses the model login of the agent's Sand identity: an administrator signs in GitHub Copilot once for the
identity (`sand admin agent-login <identity> github-copilot`, sand `docs/agent-host.md` §12), with a service account.
A run for a person uses the person's own logins (`login_required` when they are missing).

## Conformance

Footing's conformance suite of the Agent Run API (footing `packages/agent-run-contract`, docs/specs/agent-run-api.md)
runs in CI: `bun scripts/conformance.ts` starts `serve` with dev sign-in and the fake Sand on a registry of the
suite's agent (`conformance`, run persona `sum`), then runs `bun run conformance` against it as the agent's service.
Every required scenario must pass.

nquandt/footing is a separate repository and CI does not check it out, so the suite is vendored in `vendor/footing`
at the commit in `vendor/footing/PIN`. The current pin names a commit of Footing's history before its public
repository; the next re-vendor pins a commit of nquandt/footing. A contract change reaches Agent Plane only when the pin moves:
`bun scripts/vendor-footing.ts <footing checkout> <commit>`.

On the fake Sand, the agent of a run sets its outputs through the output tools (`POST /v1/run-tools/mcp` as Sand's
gateway, `src/runs/fake-agent.ts`), so the conformance runs use the same path as a real agent. The `conformance`
agent adds the input's numbers (`sum`) and sets an `explanation`; its run with `metadata.scenario: cancel` keeps
working until it is cancelled. Other personas get an example value of their output schema.
