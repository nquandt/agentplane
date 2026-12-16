/**
 * The OpenAPI document of the run API (platform ADR 0013, A5): `GET /v1/openapi.json`. The input and output schemas of each run persona are at
 * `GET /v1/agents/{id}/personas/{persona}`.
 *
 * With no sign-in, the document has only the paths and the shared shapes. A signed-in caller also gets, from the
 * registry of now, each run persona that it may invoke: its input and output schemas and a typed run request as named
 * components (`<agent>.<persona>.Input`, `.Output`, `.RunRequest`), and one path item
 * `/v1/agents/<agent>/personas/<persona>` that describes the persona.
 */
import { ERROR_CODES, FEATURES } from "./api.ts";
import { RUN_STATUSES } from "./store.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const problem = (description: string) => ({ description, content: { "application/problem+json": { schema: ref("Problem") } } });
const runAnswer = (description: string) => ({
  description,
  headers: {
    Location: { schema: { type: "string" }, description: "/v1/runs/{id}" },
    "Retry-After": { schema: { type: "integer" }, description: "Seconds until the next poll, while the run is not finished." },
  },
  content: { "application/json": { schema: ref("Run") } },
});
const runId = { name: "id", in: "path", required: true, schema: { type: "string" } };
/** The owner of a run: the agent's own work, or a person's (R-7). */
const identity = {
  oneOf: [
    { type: "object", required: ["mode"], properties: { mode: { const: "service" } } },
    {
      type: "object",
      required: ["mode", "subject"],
      additionalProperties: false,
      properties: {
        mode: { const: "on-behalf-of" },
        subject: { type: "string", description: "The person's Entra object ID (a request also takes user:<object ID>). The run uses the person's logins in Sand; the person grants the calling service in Sand." },
      },
    },
  ],
};

/** A run persona as the OpenAPI document shows it. */
export interface OpenApiPersona {
  agent: string;
  persona: string;
  description: string;
  /** The default run persona of the agent (a request with no `persona` runs it). */
  default: boolean;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
}

/** The prefix of the component names of a persona. Agent and persona IDs are `[a-z][a-z0-9-]*`: the name is unique and valid. */
export const personaComponent = (agent: string, persona: string) => `${agent}.${persona}`;

function personaParts(personas: readonly OpenApiPersona[]) {
  const schemas: Record<string, unknown> = {};
  const paths: Record<string, unknown> = {};
  for (const entry of personas) {
    const name = personaComponent(entry.agent, entry.persona);
    schemas[`${name}.Input`] = entry.input;
    schemas[`${name}.Output`] = entry.output;
    schemas[`${name}.RunRequest`] = {
      description: `POST /v1/runs for the run persona "${entry.persona}" of the agent "${entry.agent}".`,
      allOf: [
        ref("RunRequest"),
        {
          type: "object",
          required: entry.default ? ["agent", "input"] : ["agent", "persona", "input"],
          properties: { agent: { const: entry.agent }, persona: { const: entry.persona }, input: ref(`${name}.Input`) },
        },
      ],
    };
    paths[`/v1/agents/${entry.agent}/personas/${entry.persona}`] = {
      get: {
        operationId: `persona.${name}`,
        summary: `The run persona "${entry.persona}" of the agent "${entry.agent}"${entry.default ? " (the default run persona)" : ""}.`,
        description: `${entry.description}\n\nStart a run with POST /v1/runs and the body ${name}.RunRequest. The input is checked against ${name}.Input; result.output of the run is valid against ${name}.Output.`,
        responses: {
          "200": {
            description: "The persona.",
            content: {
              "application/json": {
                schema: { allOf: [ref("RunPersona"), { type: "object", properties: { inputSchema: ref(`${name}.Input`), outputSchema: ref(`${name}.Output`) } }] },
              },
            },
          },
          "404": { description: "No such agent or persona (or the caller may not invoke the agent)." },
        },
      },
    };
  }
  return { schemas, paths };
}

/**
 * The OpenAPI document. `personas`: the run personas to show (only those that the caller may invoke); none with no
 * sign-in.
 */
export function openApiDocument(version: string, personas: readonly OpenApiPersona[] = []): Record<string, unknown> {
  const extra = personaParts(personas);
  return {
    openapi: "3.1.0",
    info: {
      title: "Agent Plane runs",
      version,
      description:
        "Typed runs of the agents of Agent Plane (platform ADR 0013). A run persona declares an input schema and an output schema; the caller sends input, and gets the output. Errors are RFC 9457 problem+json with a `code`.",
    },
    security: [{ entra: [] }],
    paths: {
      "/v1/agents": {
        get: {
          summary: "The agents that the caller may invoke, with their personas (`kind: run` for run personas).",
          responses: { "200": { description: "The agents.", content: { "application/json": { schema: ref("AgentList") } } } },
        },
      },
      "/v1/agents/{id}/personas/{persona}": {
        get: {
          summary: "A run persona with its input schema and output schema.",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "persona", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "200": { description: "The persona.", content: { "application/json": { schema: ref("RunPersona") } } }, "404": { description: "No such agent or persona." } },
        },
      },
      ...extra.paths,
      "/v1/runs": {
        post: {
          summary: "Start a run.",
          description:
            "The body for a run persona is the component <agent>.<persona>.RunRequest. A signed-in caller gets these components for the run personas that it may invoke.",
          parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", minLength: 1, maxLength: 255 } }],
          requestBody: { required: true, content: { "application/json": { schema: ref("RunRequest") } } },
          responses: {
            "202": runAnswer("The run is accepted."),
            "200": runAnswer("The same Idempotency-Key and the same request: the first run."),
            "400": problem("invalid_request, invalid_input, unknown_agent, unsupported_feature or model_not_allowed."),
            "401": problem("unauthorized."),
            "403": problem("forbidden: the caller is not in the invoke list."),
            "409": problem("idempotency_conflict."),
          },
        },
      },
      "/v1/runs/{id}": {
        get: {
          summary: "A run. It moves on when it is read.",
          parameters: [runId, { name: "wait", in: "query", required: false, schema: { type: "integer", minimum: 0, maximum: 25 }, description: "Long poll: wait up to this many seconds for the end of the run." }],
          responses: { "200": runAnswer("The run."), "404": problem("not_found.") },
        },
      },
      "/v1/runs/{id}/cancel": {
        post: { summary: "Cancel a run. Idempotent.", parameters: [runId], responses: { "202": runAnswer("The run, cancelled (or as it ended)."), "404": problem("not_found.") } },
      },
      "/v1/runs/{id}/questions": {
        get: {
          summary: "The agent's open questions (a run with questions.route owner; else none).",
          parameters: [runId],
          responses: { "200": { description: "{ questions: Question[] }" }, "404": problem("not_found."), "503": problem("unavailable.") },
        },
      },
      "/v1/runs/{id}/questions/{question}": {
        post: {
          summary: "Answer the agent's open question: the run's person, or the caller that made the run. The first answer wins.",
          parameters: [runId, { name: "question", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["clientRequestId"],
                  properties: {
                    clientRequestId: { type: "string", maxLength: 200 },
                    values: { type: "array", items: { type: "array", items: { type: "string" } }, description: "One value list for each question of the request, in order." },
                    fields: { type: "object", description: "By question ID (or number, from 1), or by form field name." },
                  },
                },
              },
            },
          },
          responses: {
            "200": runAnswer("The run, moved on."),
            "400": problem("invalid_request, invalid_answer."),
            "403": problem("forbidden."),
            "404": problem("not_found."),
            "409": problem("not_open: answered already, canceled, the turn ended, or the run takes no answers."),
          },
        },
      },
      "/v1/runs/{id}/artifacts/{name}": {
        get: {
          summary: "An artifact of a run. None in this version (Sand S6; the agent pushes its branch).",
          parameters: [runId, { name: "name", in: "path", required: true, schema: { type: "string" } }],
          responses: { "404": problem("not_found.") },
        },
      },
    },
    components: {
      securitySchemes: {
        entra: {
          type: "oauth2",
          description: "Entra ID. A person: the delegated scope AgentPlane.Use. A service: an app-only token with the app role AgentPlane.Invoke.",
          flows: { clientCredentials: { tokenUrl: "https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token", scopes: {} } },
        },
      },
      schemas: {
        RunRequest: {
          type: "object",
          additionalProperties: false,
          required: ["agent", "input"],
          properties: {
            agent: { type: "string" },
            persona: { type: "string", description: "A run persona. Default: the agent's first run persona." },
            input: { description: "Checked against the persona's input schema (invalid_input)." },
            requestedBy: { type: "string", description: "user:<object ID> of the person who asked. For the record only." },
            correlationId: { type: "string", maxLength: 128 },
            metadata: { type: "object", additionalProperties: { type: "string", maxLength: 256 }, maxProperties: 16 },
            model: { type: "object", required: ["provider"], properties: { provider: { type: "string" }, name: { type: "string" } } },
            limits: { type: "object", properties: { timeoutSeconds: { type: "integer", minimum: 1 }, maxTurns: { type: "integer", minimum: 1 } } },
            identity,
            callback: {
              type: "object",
              required: ["url"],
              properties: { url: { type: "string", format: "uri", description: "https on port 443, a host registered for the caller. Standard Webhooks; body {id, status, updatedAt}." } },
            },
            questions: {
              type: "object",
              required: ["route"],
              properties: { route: { enum: ["off", "owner"], description: "owner: the run's person answers the agent's questions; the run waits. Needs identity on-behalf-of or requestedBy." } },
            },
          },
        },
        Run: {
          type: "object",
          required: ["id", "agent", "persona", "status", "createdAt"],
          properties: {
            id: { type: "string" },
            agent: { type: "string" },
            persona: { type: "string" },
            status: { enum: [...RUN_STATUSES] },
            requestedBy: { type: "string" },
            correlationId: { type: "string" },
            identity,
            metadata: { type: "object", additionalProperties: { type: "string" } },
            input: {},
            model: { type: "string" },
            limits: { type: "object" },
            createdAt: { type: "string", format: "date-time" },
            startedAt: { type: ["string", "null"], format: "date-time" },
            finishedAt: { type: ["string", "null"], format: "date-time" },
            deadlineAt: { type: "string", format: "date-time" },
            updatedAt: { type: "string", format: "date-time" },
            expiresAt: { type: ["string", "null"], format: "date-time", description: "The run is kept at least until then (7 days after its end); null while it is active." },
            callback: { type: "object", properties: { url: { type: "string" } } },
            resumes: { type: "integer", description: "Resumes of the run (at most 2)." },
            questions: {
              type: "object",
              description: "A run with questions.route owner only. waiting: the open questions while the run waits for its person; null when it does not wait.",
              properties: {
                route: { const: "owner" },
                waiting: { type: ["object", "null"], properties: { since: { type: "string", format: "date-time" }, questions: { type: "array", items: { type: "object" } } } },
              },
            },
            outputs: { type: "object", description: "The outputs that are set, each one valid. In every state, also failed (partial outputs)." },
            missing: { type: "array", items: { type: "string" }, description: "Required outputs that are not set." },
            invalid: {
              type: "array",
              description: "Outputs whose last set failed, with the problems; `/` for rules of the whole output, `message` for a last message that is not one JSON object.",
              items: { type: "object", properties: { field: { type: "string" }, problems: { type: "array", items: { type: "string" } } } },
            },
            result: {
              type: ["object", "null"],
              properties: { output: { description: "Valid against the persona's output schema." }, text: { type: "string" }, artifacts: { type: "array", maxItems: 0 } },
            },
            error: { type: ["object", "null"], properties: { code: { type: "string" }, message: { type: "string" }, retryable: { type: "boolean" } } },
          },
        },
        RunPersona: {
          type: "object",
          properties: {
            agent: { type: "string" },
            id: { type: "string" },
            kind: { const: "run" },
            description: { type: "string" },
            default: { type: "boolean" },
            inputSchema: { type: "object" },
            outputSchema: { type: "object" },
            limits: { type: "object" },
            model: { type: ["string", "null"] },
            models: { type: "array", items: { type: "string" } },
          },
        },
        AgentList: {
          type: "object",
          properties: {
            agents: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  displayName: { type: "string" },
                  description: { type: "string" },
                  personas: {
                    type: "array",
                    items: { type: "object", properties: { id: { type: "string" }, kind: { enum: ["conversation", "run"] }, description: { type: "string" }, default: { type: "boolean" } } },
                  },
                  features: { type: "array", items: { enum: [...FEATURES] } },
                  limits: { type: "object" },
                  defaultModel: { type: "object", properties: { provider: { type: "string" }, name: { type: "string" } } },
                },
              },
            },
          },
        },
        Problem: {
          type: "object",
          required: ["title", "status", "code"],
          properties: {
            type: { type: "string" },
            title: { type: "string" },
            status: { type: "integer" },
            detail: { type: "string" },
            code: { enum: Object.keys(ERROR_CODES) },
            errors: { type: "array", items: { type: "string" } },
          },
        },
        ...extra.schemas,
      },
    },
  };
}
