import { describe, expect, test } from "bun:test";
import { canInvoke } from "../src/access.ts";
import { createApi } from "../src/api.ts";
import { devAuthenticator, type Caller } from "../src/auth.ts";
import { instructionsKey } from "../src/registry/instructions.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { personaComponent } from "../src/runs/openapi.ts";
import { EXAMPLE, LAB_MAINTAINERS } from "./helpers.ts";

const { registry } = loadRegistry(EXAMPLE);
const api = createApi({ registry: () => registry, authenticate: devAuthenticator(), version: "1.2.3" });

const FOOTING = "service:00000000-0000-0000-0000-00000000f001";
const OTHER_SERVICE = "service:00000000-0000-0000-0000-00000000f002";
const ENGINEER = "user:22222222-2222-2222-2222-222222222222";

async function documentFor(headers: Record<string, string>) {
  const response = await api(new Request("http://local/v1/openapi.json", { headers }));
  return { status: response.status, body: (await response.json()) as any };
}
const as = (principal: string, extra: Record<string, string> = {}) => ({ "x-agentplane-principal": principal, ...extra });
const service = (principal: string) => as(principal, { "x-agentplane-roles": "AgentPlane.Invoke" });

const COMPONENT_NAME = /^[a-zA-Z0-9._-]+$/;
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

/** A JSON pointer (`#/a/b`) in the document, or undefined. */
function resolve(document: any, pointer: string): unknown {
  if (!pointer.startsWith("#/")) return undefined;
  let node = document;
  for (const raw of pointer.slice(2).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (node === null || typeof node !== "object" || !(key in node)) return undefined;
    node = node[key];
  }
  return node;
}

/**
 * The structural rules of OpenAPI 3.1 that the document must keep (no validator dependency): the required fields, the
 * names of the components, each `$ref` resolves, each path starts with `/`, each operation has responses and a unique
 * operationId, and each `{name}` of a path template is a path parameter.
 */
function problems(document: any): string[] {
  const found: string[] = [];
  if (!/^3\.1\.\d+$/.test(document.openapi ?? "")) found.push("openapi is not 3.1.x");
  if (typeof document.info?.title !== "string" || typeof document.info?.version !== "string") found.push("info needs title and version");
  if (typeof document.paths !== "object") found.push("no paths");
  for (const [kind, entries] of Object.entries(document.components ?? {})) {
    for (const name of Object.keys(entries as object)) if (!COMPONENT_NAME.test(name)) found.push(`components.${kind}: the name "${name}" is not valid`);
  }
  const visit = (node: unknown, at: string) => {
    if (Array.isArray(node)) return node.forEach((entry, index) => visit(entry, `${at}/${index}`));
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref") {
        if (typeof value !== "string" || resolve(document, value) === undefined) found.push(`${at}: $ref ${String(value)} does not resolve`);
      } else visit(value, `${at}/${key}`);
    }
  };
  visit(document, "#");
  const operationIds = new Set<string>();
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    if (!path.startsWith("/")) found.push(`the path "${path}" does not start with /`);
    const names = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
    for (const method of METHODS) {
      const operation = (item as any)[method];
      if (!operation) continue;
      if (!operation.responses || Object.keys(operation.responses).length === 0) found.push(`${method} ${path} has no responses`);
      if (operation.operationId) {
        if (operationIds.has(operation.operationId)) found.push(`the operationId "${operation.operationId}" is not unique`);
        operationIds.add(operation.operationId);
      }
      const parameters = (operation.parameters ?? []).filter((parameter: any) => parameter.in === "path").map((parameter: any) => parameter.name);
      for (const name of names) if (!parameters.includes(name)) found.push(`${method} ${path} has no path parameter "${name}"`);
    }
  }
  return found;
}

/** The run personas that the caller may invoke, from the registry. */
function invocable(caller: Caller) {
  return [...registry.agents.values()]
    .filter((agent) => canInvoke(registry, agent.id, caller).allow)
    .flatMap((agent) => agent.runPersonas.map((persona) => ({ agent: agent.id, persona: persona.id, loaded: registry.runs.get(instructionsKey(agent.id, persona.id))! })));
}
const caller = (principal: string, groups: string[] = [], roles: string[] = []): Caller => ({
  principal,
  name: null,
  userId: principal.startsWith("user:") ? principal.slice(5) : null,
  serviceId: principal.startsWith("service:") ? principal.slice(8) : null,
  groups,
  groupsOverage: false,
  roles,
  chain: [],
  via: "dev",
});

describe("GET /v1/openapi.json", () => {
  test("with no sign-in: the base document, valid, with no persona", async () => {
    const { status, body } = await documentFor({});
    expect(status).toBe(200);
    expect(problems(body)).toEqual([]);
    expect(body.info.version).toBe("1.2.3");
    expect(Object.keys(body.components.schemas).some((name) => name.includes("."))).toBe(false);
  });

  test("a service that may invoke footing: each of its run personas with the registry's schemas", async () => {
    const { status, body } = await documentFor(service(FOOTING));
    expect(status).toBe(200);
    expect(problems(body)).toEqual([]);
    const expected = invocable(caller(FOOTING, [], ["AgentPlane.Invoke"]));
    expect(expected.map((entry) => `${entry.agent}/${entry.persona}`)).toEqual(["footing/reader", "footing/author"]);
    for (const { agent, persona, loaded } of expected) {
      const name = personaComponent(agent, persona);
      expect(body.components.schemas[`${name}.Input`]).toEqual(loaded.input);
      expect(body.components.schemas[`${name}.Output`]).toEqual(loaded.output);
      expect(body.components.schemas[`${name}.RunRequest`].allOf[1].properties).toEqual({
        agent: { const: agent },
        persona: { const: persona },
        input: { $ref: `#/components/schemas/${name}.Input` },
      });
      const path = body.paths[`/v1/agents/${agent}/personas/${persona}`];
      expect(path.get.description).toContain(registry.agents.get(agent)!.runPersonas.find((entry) => entry.id === persona)!.description);
    }
    // The default persona may be left out of the request; another one is required.
    expect(body.components.schemas["footing.reader.RunRequest"].allOf[1].required).toEqual(["agent", "input"]);
    expect(body.components.schemas["footing.author.RunRequest"].allOf[1].required).toEqual(["agent", "persona", "input"]);
    // Exactly the personas of the registry: no other persona component or path.
    const names = Object.keys(body.components.schemas).filter((key) => key.endsWith(".Input"));
    expect(names).toEqual(expected.map((entry) => `${personaComponent(entry.agent, entry.persona)}.Input`));
  });

  test("a person sees the run personas of the agents that the person may invoke", async () => {
    const { body } = await documentFor(as(ENGINEER, { "x-agentplane-groups": LAB_MAINTAINERS }));
    expect(problems(body)).toEqual([]);
    const expected = invocable(caller(ENGINEER, [LAB_MAINTAINERS]));
    expect(expected.length).toBeGreaterThan(0);
    const names = Object.keys(body.components.schemas).filter((key) => key.endsWith(".Input"));
    expect(names).toEqual(expected.map((entry) => `${personaComponent(entry.agent, entry.persona)}.Input`));
  });

  test("a caller that may invoke no agent with run personas gets no persona", async () => {
    const { status, body } = await documentFor(service(OTHER_SERVICE));
    expect(status).toBe(200);
    expect(Object.keys(body.components.schemas).filter((key) => key.includes("."))).toEqual([]);
    expect(Object.keys(body.paths).filter((path) => !path.includes("{") && path.includes("/personas/"))).toEqual([]);
  });

  test("a token that is not valid is a 401 that says what to do", async () => {
    const { status, body } = await documentFor({ authorization: "Bearer nonsense" });
    expect(status).toBe(401);
    expect(body.error.message).toContain("Send no token");
  });

  test("the structural check finds a $ref that does not resolve and a bad component name", () => {
    const broken = { openapi: "3.1.0", info: { title: "t", version: "1" }, paths: {}, components: { schemas: { "a b": { $ref: "#/components/schemas/nothing" } } } };
    expect(problems(broken)).toEqual(['components.schemas: the name "a b" is not valid', "#/components/schemas/a b: $ref #/components/schemas/nothing does not resolve"]);
  });
});
