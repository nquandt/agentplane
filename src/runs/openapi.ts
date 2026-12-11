/**
 * The OpenAPI document of the run API (platform ADR 0013, A5): `GET /v1/openapi.json`. The input and output schemas of each run persona are at
 * `GET /v1/agents/{id}/personas/{persona}`.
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

export function openApiDocument(version: string): Record<string, unknown> {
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
      "/v1/runs": {
        post: {
          summary: "Start a run.",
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
      },
    },
  };
}
