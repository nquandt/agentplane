import { z } from "zod";
import { ERROR_CODE_LIST } from "./errors.ts";
import { AgentList, AgentRun, AgentRunRequest, ProblemSchema, RunPersona } from "./schemas.ts";
import { RunWebhook } from "./webhooks.ts";

// OpenAPI 3.1 of the Agent Run API, generated from the zod schemas (platform ADR 0013, A5). It has the paths,
// operations and components of Agent Plane's `GET /v1/openapi.json` (agentplane `src/runs/openapi.ts`). `openapi.json`
// in this package is the generated document; a test keeps it in step (`bun run openapi` writes it again).

/** 0.2.0: typed runs (input, outputs, run personas, resuming, Standard Webhooks). 0.1.0 was prompt + output.schema. */
export const CONTRACT_VERSION = "0.2.0";

function component(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema, { target: "draft-2020-12", io, unrepresentable: "any" });
  return rest;
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (name: string) => ({ "application/json": { schema: ref(name) } });
const problem = (description: string) => ({
  description,
  content: { "application/problem+json": { schema: ref("Problem") } },
});
const retryAfter = {
  "Retry-After": {
    description: "Seconds until the next poll, while the run is not terminal.",
    schema: { type: "integer" },
  },
};
const runId = { name: "id", in: "path", required: true, schema: { type: "string" } };

function problemComponent(): Record<string, unknown> {
  const base = component(ProblemSchema, "output");
  const properties = {
    ...(base.properties as Record<string, unknown>),
    code: { type: "string", enum: ERROR_CODE_LIST },
  };
  return { ...base, properties };
}

export function openApiDocument(): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Agent Run API",
      version: CONTRACT_VERSION,
      description:
        "Typed agent runs: a run persona declares an input and an output schema; the caller sends input, polls the run (or gets a Standard Webhook), and reads outputs, missing and invalid in every state. Spec: footing docs/specs/agent-run-api.md; Agent Plane docs/runs.md; platform ADR 0013.",
    },
    security: [{ bearer: [] }],
    paths: {
      "/v1/agents": {
        get: {
          operationId: "listAgents",
          summary: "The agents (and their run personas) the caller may run.",
          responses: { "200": { description: "Agents", content: json("AgentList") }, default: problem("Error") },
        },
      },
      "/v1/agents/{id}/personas/{persona}": {
        get: {
          operationId: "getRunPersona",
          summary: "A run persona: its input and output schemas, limits and models.",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "persona", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "The run persona", content: json("RunPersona") },
            "404": { description: "not_found (an agent or run persona the caller cannot see)" },
            default: problem("Error"),
          },
        },
      },
      "/v1/runs": {
        post: {
          operationId: "createRun",
          summary: "Create a run.",
          parameters: [
            { name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", maxLength: 255 } },
          ],
          requestBody: { required: true, content: json("AgentRunRequest") },
          responses: {
            "202": {
              description: "Accepted (a repeat with the same key and body returns the same run).",
              headers: { ...retryAfter, Location: { schema: { type: "string" } } },
              content: json("AgentRun"),
            },
            "400": problem(
              "invalid_request, invalid_input (with errors), unknown_agent, unsupported_feature, model_not_allowed",
            ),
            "401": problem("unauthorized"),
            "403": problem("forbidden"),
            "409": problem("idempotency_conflict"),
            default: problem("Error"),
          },
        },
      },
      "/v1/runs/{id}": {
        get: {
          operationId: "getRun",
          summary: "A run: outputs, missing and invalid in every state; result or error when it ended.",
          parameters: [
            runId,
            {
              name: "wait",
              in: "query",
              required: false,
              description: "Long poll: answer when the status changes or after this many seconds (0–25).",
              schema: { type: "integer", minimum: 0, maximum: 25 },
            },
          ],
          responses: {
            "200": { description: "The run", headers: retryAfter, content: json("AgentRun") },
            "404": problem("not_found"),
            default: problem("Error"),
          },
        },
      },
      "/v1/runs/{id}/cancel": {
        post: {
          operationId: "cancelRun",
          summary: "Ask to cancel; idempotent.",
          parameters: [runId],
          responses: {
            "202": { description: "The run", content: json("AgentRun") },
            "404": problem("not_found"),
            default: problem("Error"),
          },
        },
      },
      "/v1/runs/{id}/artifacts/{name}": {
        get: {
          operationId: "getArtifact",
          summary:
            "Artifact bytes, with Content-Type and Digest (sha-256=<base64>). Agent Plane: always not_found (no artifacts yet).",
          parameters: [runId, { name: "name", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "The bytes",
              headers: { Digest: { schema: { type: "string" } } },
              content: {
                "application/octet-stream": {
                  schema: { type: "string", contentMediaType: "application/octet-stream" },
                },
              },
            },
            "404": problem("not_found"),
            default: problem("Error"),
          },
        },
      },
    },
    webhooks: {
      runStatus: {
        post: {
          operationId: "runStatusWebhook",
          summary:
            "Standard Webhooks (webhook-id, webhook-timestamp, webhook-signature v1 HMAC-SHA256) on each change of status. Verify, dedupe on webhook-id, then GET the run.",
          requestBody: { required: true, content: json("RunWebhook") },
          responses: {
            "2XX": { description: "Received; anything else is retried (5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 10 h)." },
          },
        },
      },
    },
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      schemas: {
        AgentRunRequest: component(AgentRunRequest, "input"),
        AgentRun: component(AgentRun, "output"),
        AgentList: component(AgentList, "output"),
        RunPersona: component(RunPersona, "output"),
        RunWebhook: component(RunWebhook, "output"),
        Problem: problemComponent(),
      },
    },
  };
}

export function openApiJson(): string {
  return `${JSON.stringify(openApiDocument(), null, 2)}\n`;
}

if (import.meta.main) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(new URL("../openapi.json", import.meta.url), openApiJson());
}
