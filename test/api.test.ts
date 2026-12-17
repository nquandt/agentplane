import { describe, expect, test } from "bun:test";
import { createApi } from "../src/api.ts";
import { devAuthenticator } from "../src/auth.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { ENGINEERS, EXAMPLE, PERSON, LAB_MAINTAINERS, LAB_SPONSOR, LAB_TEAM } from "./helpers.ts";
import { UnavailableError } from "@agentplane/handoff";
import { FakeSand } from "../src/sand.ts";
import { ConversationStore } from "../src/store.ts";

const { registry } = loadRegistry(EXAMPLE);
const api = createApi({ registry: () => registry, authenticate: devAuthenticator() });

async function get(path: string, groups: string[] = [], principal = `user:${PERSON}`) {
  const response = await api(new Request(`http://local${path}`, {
    headers: { "x-agentplane-principal": principal, "x-agentplane-groups": groups.join(",") },
  }));
  return { status: response.status, body: (await response.json()) as any };
}

describe("api", () => {
  test("health needs no sign-in", async () => {
    const response = await api(new Request("http://local/healthz"));
    expect(response.status).toBe(200);
  });

  test("no caller: 401", async () => {
    const response = await api(new Request("http://local/v1/agents"));
    expect(response.status).toBe(401);
  });

  test("the list has only the agents that the caller may invoke", async () => {
    const { body } = await get("/v1/agents", [ENGINEERS]);
    expect(body.agents.map((a: any) => a.id)).toEqual(["platform"]);
    expect(body.agents[0].environments).toBeUndefined();
  });

  test("the directory has every agent, with canInvoke", async () => {
    const { body } = await get("/v1/directory", [ENGINEERS]);
    const flags = Object.fromEntries(body.agents.map((a: any) => [a.id, a.canInvoke]));
    expect(flags).toEqual({ footing: false, payments: false, platform: true, lab: false });
  });

  test("the page of an agent: people, personas, grants and tool patterns, environments; no identities", async () => {
    const { status, body } = await get("/v1/agents/lab", [LAB_TEAM]);
    expect(status).toBe(200);
    const agent = body.agent;
    expect(agent).toMatchObject({ id: "lab", displayName: "Lab", team: "lab", visibility: "team" });
    expect(agent.sponsors).toEqual([{ principal: `user:${LAB_SPONSOR}`, name: null }]);
    expect(agent.maintainers).toEqual({ people: [], groups: [{ id: LAB_MAINTAINERS, member: false }] });
    expect(agent.invoke).toEqual({ people: [], groups: [{ id: LAB_TEAM, member: true }] });
    expect(agent.personas.map((p: any) => [p.id, p.default])).toEqual([["reviewer", true], ["researcher", false]]);
    expect(agent.personas[0].instructions).toContain("Persona: reviewer.");
    expect(agent.grants[0]).toEqual({ upstream: "github", maxTier: "write", note: null, tools: "github__*" });
    expect(agent.mcp).toEqual({ servers: { default: { gateway: "default", tools: ["github__*", "confluence__*", "azure-devops__*"] } } });
    expect(agent.environments).toEqual([{ name: "dev", current: false, pools: [{ id: "cloud-shared", description: "The shared cloud pool for agents." }] }]);
    expect(body.access).toEqual({ invoke: { allow: true }, maintain: { allow: false, reason: "not_maintainer", message: expect.any(String) }, readInstructions: true });
    const text = JSON.stringify(body);
    for (const secret of ["00000000-0000-0000-0000-00000000c001", "lab-dev", "entraAgentId", "sandIdentity", "githubApp", "switchboardProfile", "elevations"]) {
      expect(text).not.toContain(secret);
    }
  });

  test("a caller who cannot invoke the agent sees its page, without the instructions", async () => {
    const other = await get("/v1/agents/lab", [ENGINEERS]);
    expect(other.status).toBe(200);
    expect(other.body.access.readInstructions).toBe(false);
    expect(other.body.agent.personas.every((p: any) => p.instructions === null)).toBe(true);
    const maintainer = await get("/v1/agents/lab", [LAB_MAINTAINERS]);
    expect(maintainer.body.access.maintain).toEqual({ allow: true });
    expect(maintainer.body.agent.personas[0].instructions).not.toBeNull();
    const auditor = await api(new Request("http://local/v1/agents/lab", { headers: { "x-agentplane-principal": `user:${PERSON}`, "x-agentplane-roles": "AgentPlane.Auditor" } }));
    expect(((await auditor.json()) as any).access.readInstructions).toBe(true);
  });

  test("an agent with no persona gives the instructions of its sessions", async () => {
    const { body } = await get("/v1/agents/platform", [ENGINEERS]);
    expect(body.agent.personas).toEqual([]);
    expect(body.agent.instructions).toContain('You are the agent "Platform" (platform)');
    expect(body.agent.mcp).toBeNull();
  });

  test("the page of an agent lists its run personas, for the web app's test form", async () => {
    const footing = await get("/v1/agents/footing", [LAB_MAINTAINERS]);
    expect(footing.body.agent.runPersonas).toEqual([
      { id: "reader", description: expect.any(String), default: true },
      { id: "author", description: expect.any(String), default: false },
    ]);
    expect((await get("/v1/agents/lab", [LAB_TEAM])).body.agent.runPersonas).toEqual([]);
  });

  test("access explains the decisions", async () => {
    const { body } = await get("/v1/agents/lab/access", [LAB_TEAM]);
    expect(body.invoke).toEqual({ allow: true });
    expect(body.maintain.reason).toBe("not_maintainer");
  });

  test("an agent caller sees the agents that accept it", async () => {
    const { body } = await get("/v1/agents", [], "agent:lab");
    expect(body.agents.map((a: any) => a.id)).toEqual(["platform"]);
  });

  test("unknown agent: 404; other methods: 405", async () => {
    expect((await get("/v1/agents/nobody")).status).toBe(404);
    const response = await api(new Request("http://local/v1/agents", { method: "POST", headers: { "x-agentplane-principal": `user:${PERSON}` } }));
    expect(response.status).toBe(405);
    // The sign-in comes first: a caller with no sign-in learns nothing about the paths.
    expect((await api(new Request("http://local/v1/agents", { method: "POST" }))).status).toBe(401);
  });
  test("a write refused during handoff returns 503 with Retry-After", async () => {
    const store = new ConversationStore();
    store.touchPerson = async () => {
      throw new UnavailableError("writer handoff in progress", 3);
    };
    const gated = createApi({
      registry: () => registry,
      authenticate: devAuthenticator(),
      conversations: { store, sand: new FakeSand({ manual: true }), environment: "dev" },
    });
    const response = await gated(new Request("http://local/v1/me", {
      headers: { "x-agentplane-principal": `user:${PERSON}`, "x-agentplane-groups": LAB_TEAM },
    }));
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("3");
    expect(await response.json()).toMatchObject({ error: { code: "unavailable", message: "writer handoff in progress" } });
    await store.close();
  });
});

describe("GET /v1/services/orchestra/projects/{key}/agents", () => {
  const ORCHESTRA = "00000000-0000-0000-0000-0000000000f1";
  const OTHER_SERVICE = "00000000-0000-0000-0000-0000000000f2";
  const PATH = "/v1/services/orchestra/projects/lab-scheduler/agents";
  const orchestraApi = createApi({ registry: () => registry, authenticate: devAuthenticator(), orchestra: { appId: ORCHESTRA } });
  const call = async (handler: typeof api, path: string, principal?: string, roles = "AgentPlane.Invoke", method = "GET") => {
    const headers: Record<string, string> = principal ? { "x-agentplane-principal": principal, "x-agentplane-roles": roles } : {};
    const response = await handler(new Request(`http://local${path}`, { method, headers }));
    return { status: response.status, body: (await response.json()) as any };
  };

  test("Orchestra's service gets the agents that name the project: personas' instructions, MCP servers; no identities", async () => {
    const { status, body } = await call(orchestraApi, PATH, `service:${ORCHESTRA}`);
    expect(status).toBe(200);
    expect(body.items.map((item: any) => item.id)).toEqual(["lab", "platform"]);
    const [lab, platform] = body.items;
    expect(Object.keys(lab).sort()).toEqual(["description", "displayName", "id", "instructions", "lead", "mcp", "team", "worker"]);
    expect(lab).toMatchObject({ id: "lab", displayName: "Lab", team: "lab", instructions: null });
    expect(lab.lead.id).toBe("reviewer");
    expect(lab.lead.instructions).toContain("Persona: reviewer.");
    expect(lab.worker.id).toBe("researcher");
    expect(lab.worker.instructions).toContain("Persona: researcher.");
    expect(lab.mcp).toEqual({ servers: { default: { gateway: "default", tools: ["github__*", "confluence__*", "azure-devops__*"] } } });
    // An agent with no personas: its own instructions, no lead and no worker.
    expect(platform).toMatchObject({ id: "platform", team: "platform", lead: null, worker: null, mcp: null });
    expect(platform.instructions).toContain('You are the agent "Platform" (platform)');
    const text = JSON.stringify(body);
    for (const secret of ["00000000-0000-0000-0000-00000000c001", "00000000-0000-0000-0000-00000000c003", "lab-dev", "entraAgentId", "sandIdentity", "githubApp", "switchboardProfile", "read-only", "elevations", "sponsors", "invoke", "environments", "cloud-shared"]) {
      expect(text).not.toContain(secret);
    }
  });

  test("a project that no agent names: an empty list; a path that is not a project key: 400", async () => {
    expect(await call(orchestraApi, "/v1/services/orchestra/projects/nobody-here/agents", `service:${ORCHESTRA}`)).toEqual({ status: 200, body: { items: [] } });
    expect((await call(orchestraApi, "/v1/services/orchestra/projects/Lab_Scheduler/agents", `service:${ORCHESTRA}`)).status).toBe(400);
    expect((await call(orchestraApi, "/v1/services/orchestra/projects/%E0%A4%A/agents", `service:${ORCHESTRA}`)).status).toBe(400);
  });

  test("another service, a person and an agent: 403; no sign-in: 401; another method: 405", async () => {
    const other = await call(orchestraApi, PATH, `service:${OTHER_SERVICE}`);
    expect(other).toEqual({ status: 403, body: { error: { code: "forbidden", message: expect.any(String) } } });
    expect((await call(orchestraApi, PATH, `user:${PERSON}`, "")).status).toBe(403);
    expect((await call(orchestraApi, PATH, `user:${LAB_SPONSOR}`, "AgentPlane.Auditor")).status).toBe(403);
    expect((await call(orchestraApi, PATH, "agent:lab", "")).status).toBe(403);
    expect((await call(orchestraApi, PATH)).status).toBe(401);
    expect((await call(orchestraApi, PATH, `service:${ORCHESTRA}`, "AgentPlane.Invoke", "POST")).status).toBe(405);
  });

  test("not configured (no AGENTPLANE_ORCHESTRA_APP_ID): 404, also for the Orchestra service; another Orchestra path: 404", async () => {
    expect((await call(api, PATH, `service:${ORCHESTRA}`)).status).toBe(404);
    expect((await call(api, PATH)).status).toBe(404);
    expect((await call(orchestraApi, "/v1/services/orchestra/projects/lab-scheduler", `service:${ORCHESTRA}`)).status).toBe(404);
  });
});
