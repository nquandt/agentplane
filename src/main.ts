#!/usr/bin/env bun
/**
 * agentplane check <registry folder>   Check a registry. Exit 0: no errors; 1: errors; 2: bad usage.
 * agentplane agent new <id> [options]  Scaffold agents/<id>.yaml and its persona in a registry and print the steps
 *                                      that a person must do (src/onboard.ts; --help for the options).
 * agentplane serve                     Serve the API and the web app. The settings are in README.md; in short:
 *
 *   AGENTPLANE_REGISTRY        the registry folder (required)
 *   PORT                       default 8080
 *   AGENTPLANE_TENANT_ID       Entra tenant ID      } Entra sign-in
 *   AGENTPLANE_CLIENT_ID       Agent Plane API app  }
 *   AGENTPLANE_WEB_CLIENT_ID   the web app's app ID (default: AGENTPLANE_CLIENT_ID)
 *   AGENTPLANE_DEV_AUTH=1      no sign-in: the caller comes from headers. Never in a deployment.
 *   AGENTPLANE_DEV_PEOPLE      with dev sign-in: a JSON file of people for the web app's person switch
 *   AGENTPLANE_ENVIRONMENT     the environment of the definitions to use (default "dev")
 *   AGENTPLANE_DB              the local SQLite file (default: in memory)
 *   AGENTPLANE_REPLICA_*       Blob Storage account, container and path prefix for the shared handoff library
 *   AGENTPLANE_DB_URL          the remote SQLite database over Hrana (sqliteless): http(s)://<host>/<db>/. Set: no
 *                              local file, no handoff and no Litestream; not with AGENTPLANE_DB or AGENTPLANE_REPLICA_*
 *   AGENTPLANE_DB_TOKEN        its bearer token (required, except with AGENTPLANE_DEV_AUTH=1)
 *   AGENTPLANE_SAND_URL        Sand's API. Set: conversations run on Sand.
 *   AGENTPLANE_SAND_AUDIENCE   the audience of Sand's API, for example api://<Sand app ID>
 *   AGENTPLANE_VERSION         the version that GET /v1/version gives (the deploy sets the image tag)
 *   AGENTPLANE_SAND_HARNESS    default "omp"
 *   AGENTPLANE_SAND_MODEL      optional
 *   AGENTPLANE_SAND_BACKEND    Sand's cloud backend, default "cloud"
 *   AGENTPLANE_SAND_GATEWAY    the MCP gateway of Sand for the agents' grants, default "default"
 *   AGENTPLANE_FAKE_SAND=1     conversations on an in-memory fake Sand. Only with AGENTPLANE_DEV_AUTH=1.
 *   AGENTPLANE_FAKE_SAND_DELAY_MS  the time of a fake turn (default 1500)
 *   AGENTPLANE_SAND_SESSION_LIMITS=1  send a run's deadline and turn limit to Sand (Sand S5, sand 0.23.0 and later)
 *   AGENTPLANE_RUN_TOOLS_GATEWAY  the name of Agent Plane's agent-host entry in Sand's SAND_SERVICES, whose relay
 *                              (mcp: true) carries the output tools of runs (docs/runs.md). With the fake Sand:
 *                              "agentplane" by default; "off" turns them off.
 *   AGENTPLANE_RUN_TOOLS_CALLER   service:<app ID of Sand's managed identity>: the only caller of the output tools
 *   AGENTPLANE_WEBHOOKS        JSON [{caller, hosts, audience, secretEnv?}]: the callback hosts of each caller, the Entra
 *                              audience of its receiver (a managed identity token on each try), an optional secret (docs/runs.md)
 *   AGENTPLANE_RUN_SWEEP_SECONDS  how often the active runs move on with no read, and webhooks go out (default 15; 0 = off)
 *   AGENTPLANE_RUN_INACTIVITY_SECONDS  no Sand activity for this long: stop the turn and resume (default 300)
 *   AGENTPLANE_RUN_RETENTION_DAYS  days a run is kept after its end (expiresAt; default and least 7)
 *   AGENTPLANE_RUN_SANDBOX_CLEANUP  at a run's end: `delete` its Sand sandbox (default) or `keep` it (debugging)
 *   AGENTPLANE_SAND_WEB_URL    Sand's web app: a run's view links its session (<url>/s/<session ID>). Optional.
 *   AGENTPLANE_ORCHESTRA_APP_ID  the app ID of Orchestra's service identity: the only caller of
 *                              GET /v1/services/orchestra/projects/{key}/agents. Optional; not set: that path answers 404.
 *   AGENTPLANE_WEB_DIR         the built web app (default <repo>/web/dist)
 *   AGENTPLANE_SWITCHBOARD_URL Switchboard, to wake and keep alive with Sand (src/wake.ts). Optional.
 *   AGENTPLANE_WAKE=off        no pings to Sand and Switchboard
 *   AGENTPLANE_WAKE_INTERVAL_SECONDS, _IDLE_SECONDS, _TIMEOUT_SECONDS, _TURN_SECONDS  (default 240, 600, 60, 1800)
 *   PLATFORM_STATUS_KEY, PLATFORM_DASHBOARD_IDS  optional: the status for the platform dashboard (src/status.ts)
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { managedIdentityTokens, parseWebhookCallers } from "./runs/webhooks.ts";
import { createApi, type ApiOptions, type ClientConfig, type DevPerson } from "./api.ts";
import { devAuthenticator, entraAuthenticator, parsePrincipal, USER_SCOPE, type Authenticator } from "./auth.ts";
import { agentCommand } from "./onboard.ts";
import { formatProblem, hasErrors, loadRegistry } from "./registry/load.ts";
import { azureTokenProvider, FakeSand, HttpSandClient, type SandClient } from "./sand.ts";
import type { Database } from "bun:sqlite";
import { replicaUrl, type Handoff } from "@agentplane/handoff";
import { openReplicatedDatabase } from "./handoff.ts";
import { openSqliteFile, SqliteDb, type Db } from "./db.ts";
import { LibsqlDb, libsqlSettings } from "./db-libsql.ts";
import { migrate, migrateSqlite } from "./schema.ts";
import { ConversationStore } from "./store.ts";
import { RunStore } from "./runs/store.ts";
import { fakeRunAgent } from "./runs/fake-agent.ts";
import { Waker, wakeSettings } from "./wake.ts";
import { startPlatformStatus } from "./status.ts";
import { webHandler } from "./web.ts";
/** The caller of the output tools with the fake Sand (dev sign-in headers). */
const FAKE_SAND_CALLER = "service:00000000-0000-0000-0000-0000000005a0";

function check(folder: string | undefined): number {
  if (!folder) {
    console.error("usage: agentplane check <registry folder>");
    return 2;
  }
  const { registry, problems } = loadRegistry(folder);
  for (const problem of problems) console.error(formatProblem(problem));
  const errors = problems.filter((problem) => problem.severity === "error").length;
  console.error(`${registry.agents.size} agents, ${registry.pools.size} pools, ${errors} errors, ${problems.length - errors} warnings`);
  return errors > 0 ? 1 : 0;
}

const DevPeopleFile = z.array(
  z
    .object({
      principal: z.string().transform((value, ctx) => {
        try {
          return parsePrincipal(value);
        } catch (error) {
          ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
          return z.NEVER;
        }
      }),
      name: z.string().min(1).max(200),
      groups: z.array(z.string()).default([]),
      roles: z.array(z.string()).default([]),
    })
    .strict(),
);

function devPeople(path: string | undefined): DevPerson[] {
  if (!path) return [];
  const parsed = DevPeopleFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error(`AGENTPLANE_DEV_PEOPLE (${path}): ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  return parsed.data.map((person) => ({ ...person, groups: person.groups.map((group) => group.toLowerCase()) }));
}

async function serve(): Promise<number> {
  const env = process.env;
  const root = env.AGENTPLANE_REGISTRY;
  if (!root) {
    console.error("agentplane: set AGENTPLANE_REGISTRY to the registry folder");
    return 2;
  }
  const { registry, problems } = loadRegistry(root);
  for (const problem of problems) console.error(formatProblem(problem));
  if (hasErrors(problems)) {
    console.error("agentplane: the registry has errors; the service does not start");
    return 1;
  }

  const orchestraAppId = (env.AGENTPLANE_ORCHESTRA_APP_ID ?? "").trim().toLowerCase();
  if (orchestraAppId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(orchestraAppId)) {
    console.error("agentplane: AGENTPLANE_ORCHESTRA_APP_ID must be the app (client) ID of Orchestra's service identity (a GUID)");
    return 2;
  }

  const dev = env.AGENTPLANE_DEV_AUTH === "1";
  let authenticate: Authenticator;
  let config: ClientConfig;
  const { AGENTPLANE_TENANT_ID: tenantId, AGENTPLANE_CLIENT_ID: clientId } = env;
  if (dev) {
    if (tenantId) {
      console.error("agentplane: AGENTPLANE_DEV_AUTH and AGENTPLANE_TENANT_ID are both set; use one");
      return 2;
    }
    console.warn("agentplane: DEV AUTH: the caller comes from headers, with no sign-in. Use only on a local computer.");
    authenticate = devAuthenticator();
    try {
      config = { auth: "dev", devPeople: devPeople(env.AGENTPLANE_DEV_PEOPLE) };
    } catch (error) {
      console.error(`agentplane: ${error instanceof Error ? error.message : error}`);
      return 2;
    }
  } else if (tenantId && clientId) {
    authenticate = entraAuthenticator({ tenantId, clientId });
    // The web app signs in with its own app ID (or the API's), and asks for the API's scope.
    config = { auth: "entra", tenantId, clientId: env.AGENTPLANE_WEB_CLIENT_ID || clientId, scope: `api://${clientId}/${USER_SCOPE}` };
  } else {
    console.error("agentplane: set AGENTPLANE_TENANT_ID and AGENTPLANE_CLIENT_ID, or AGENTPLANE_DEV_AUTH=1 for a local computer");
    return 2;
  }

  let sand: SandClient | undefined;
  if (env.AGENTPLANE_SAND_URL) {
    if (env.AGENTPLANE_FAKE_SAND === "1") {
      console.error("agentplane: AGENTPLANE_SAND_URL and AGENTPLANE_FAKE_SAND are both set; use one");
      return 2;
    }
    const audience = env.AGENTPLANE_SAND_AUDIENCE;
    if (!audience) {
      console.error("agentplane: AGENTPLANE_SAND_URL needs AGENTPLANE_SAND_AUDIENCE (for example api://<Sand app ID>)");
      return 2;
    }
    sand = new HttpSandClient({
      baseUrl: env.AGENTPLANE_SAND_URL,
      token: await azureTokenProvider(audience),
      harness: env.AGENTPLANE_SAND_HARNESS || "omp",
      model: env.AGENTPLANE_SAND_MODEL || undefined,
      backend: env.AGENTPLANE_SAND_BACKEND || "cloud",
    });
    console.error(`agentplane: Sand at ${env.AGENTPLANE_SAND_URL}`);
  } else if (env.AGENTPLANE_FAKE_SAND === "1") {
    if (!dev) {
      console.error("agentplane: AGENTPLANE_FAKE_SAND needs AGENTPLANE_DEV_AUTH=1");
      return 2;
    }
    const delayMs = Number(env.AGENTPLANE_FAKE_SAND_DELAY_MS ?? 1500);
    console.warn("agentplane: FAKE SAND: conversations run on an in-memory fake, with fake answers.");
    // A run's fake agent sets its outputs through the output tools (src/runs/fake-agent.ts), or gives them as its last
    // message without them. A chat gets the default fake answer.
    const chat = new FakeSand({ delayMs: 0 });
    const agent = fakeRunAgent({ registry: () => registry, store: () => runStore, tools: () => runTools, api: () => api });
    sand = new FakeSand({
      delayMs: Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 1500,
      hold: (prompt) => agent.hold(prompt),
      answer: async (prompt) => {
        const answer = await agent.answer(prompt);
        return answer === undefined ? chat.defaultAnswer(prompt) : answer;
      },
    });
  }

  // The output tools of runs (docs/runs.md, "Output tools"): the relay of Agent Plane's host entry in Sand, and Sand's caller.
  // With the fake Sand they are on (the fake sets the outputs itself) unless AGENTPLANE_RUN_TOOLS_GATEWAY=off.
  let runTools: { gateway: string; caller: string } | undefined;
  const toolsGateway = env.AGENTPLANE_RUN_TOOLS_GATEWAY ?? (sand instanceof FakeSand ? "agentplane" : "");
  if (toolsGateway && toolsGateway !== "off") {
    let caller = env.AGENTPLANE_RUN_TOOLS_CALLER ?? (sand instanceof FakeSand ? FAKE_SAND_CALLER : "");
    try {
      caller = parsePrincipal(caller);
    } catch {
      console.error("agentplane: AGENTPLANE_RUN_TOOLS_CALLER must be service:<app ID of Sand's managed identity>");
      return 2;
    }
    if (!caller.startsWith("service:")) {
      console.error("agentplane: AGENTPLANE_RUN_TOOLS_CALLER must be service:<app ID of Sand's managed identity>");
      return 2;
    }
    runTools = { gateway: toolsGateway, caller };
    console.error(`agentplane: runs give their output with the output tools (Sand gateway "${toolsGateway}")`);
  }
  let runStore: RunStore | undefined;
  let api: ReturnType<typeof createApi> | undefined;

  let conversations: ApiOptions["conversations"];
  let runs: ApiOptions["runs"];
  let handoff: Handoff<Database> | undefined;
  let db: Db | undefined;
  // The remote store (sqliteless over Hrana) or the file store; never both.
  const remote = libsqlSettings(env, dev);
  if (typeof remote === "string") {
    console.error(`agentplane: ${remote}`);
    return 2;
  }
  if (sand && remote) {
    db = LibsqlDb.open(remote);
    try {
      await migrate(db);
    } catch (error) {
      console.error(`agentplane: the remote database at AGENTPLANE_DB_URL failed: ${error instanceof Error ? error.message : error}`);
      await db.close();
      return 2;
    }
    console.error(`agentplane: the store is the remote database ${new URL(remote.url).origin} (sqliteless); no local file, no handoff`);
  } else if (sand) {
    const dbPath = env.AGENTPLANE_DB ?? ":memory:";
    const account = env.AGENTPLANE_REPLICA_ACCOUNT;
    const container = env.AGENTPLANE_REPLICA_CONTAINER;
    const prefix = env.AGENTPLANE_REPLICA_PATH;
    const hasReplicaSettings = Boolean(account || container || prefix);
    if (hasReplicaSettings && (!account || !container || !prefix)) {
      console.error("agentplane: AGENTPLANE_REPLICA_ACCOUNT, AGENTPLANE_REPLICA_CONTAINER and AGENTPLANE_REPLICA_PATH must be set together");
      return 2;
    }
    if (hasReplicaSettings) {
      if (dbPath === ":memory:") {
        console.error("agentplane: AGENTPLANE_DB must be a local file when Blob replication is enabled");
        return 2;
      }
      if (!env.LITESTREAM_AZURE_ACCOUNT_KEY) {
        console.error("agentplane: LITESTREAM_AZURE_ACCOUNT_KEY must be set when Blob replication is enabled");
        return 2;
      }
      const replica = {
        account: account!,
        container: container!,
        path: prefix!,
        ...(env.AGENTPLANE_REPLICA_ENDPOINT ? { endpoint: env.AGENTPLANE_REPLICA_ENDPOINT } : {}),
        ...(env.AGENTPLANE_REPLICA_SYNC_INTERVAL ? { syncInterval: env.AGENTPLANE_REPLICA_SYNC_INTERVAL } : {}),
      };
      const expectedUrl = replicaUrl(replica);
      if (env.LITESTREAM_REPLICA_URL && env.LITESTREAM_REPLICA_URL !== expectedUrl) {
        console.error("agentplane: LITESTREAM_REPLICA_URL does not match the Agent Plane replica settings");
        return 2;
      }
      process.env.LITESTREAM_REPLICA_URL = expectedUrl;
      const opened = await openReplicatedDatabase({
        ...replica,
        databasePath: dbPath,
        legacyPath: env.AGENTPLANE_LEGACY_DB ?? "/data/agentplane.db",
        initialize: migrateSqlite,
      });
      handoff = opened.handoff;
      db = opened.store;
    } else {
      const sqlite = openSqliteFile(dbPath);
      migrateSqlite(sqlite);
      db = SqliteDb.of(sqlite);
    }
  }
  if (sand && db) {
    conversations = {
      store: new ConversationStore(db),
      sand,
      environment: env.AGENTPLANE_ENVIRONMENT ?? "dev",
      gateway: env.AGENTPLANE_SAND_GATEWAY || "default",
    };
    runStore = new RunStore(db);
    const callers = env.AGENTPLANE_WEBHOOKS ? parseWebhookCallers(env.AGENTPLANE_WEBHOOKS, env) : undefined;
    if (typeof callers === "string") {
      console.error(`agentplane: ${callers}`);
      await (handoff ? handoff.close() : db?.close());
      return 2;
    }
    const inactivity = Number(env.AGENTPLANE_RUN_INACTIVITY_SECONDS || 300);
    const retention = Number(env.AGENTPLANE_RUN_RETENTION_DAYS || 7);
    if (!Number.isInteger(inactivity) || inactivity < 60) {
      console.error("agentplane: AGENTPLANE_RUN_INACTIVITY_SECONDS must be a whole number, at least 60");
      await (handoff ? handoff.close() : db?.close());
      return 2;
    }
    if (!Number.isInteger(retention) || retention < 7) {
      console.error("agentplane: AGENTPLANE_RUN_RETENTION_DAYS must be a whole number, at least 7");
      await (handoff ? handoff.close() : db?.close());
      return 2;
    }
    const cleanup = (env.AGENTPLANE_RUN_SANDBOX_CLEANUP || "delete").toLowerCase();
    if (cleanup !== "delete" && cleanup !== "keep") {
      console.error('agentplane: AGENTPLANE_RUN_SANDBOX_CLEANUP must be "delete" or "keep"');
      await (handoff ? handoff.close() : db?.close());
      return 2;
    }
    if (cleanup === "keep") console.error("agentplane: the sandboxes of finished runs are kept (AGENTPLANE_RUN_SANDBOX_CLEANUP=keep)");
    runs = {
      store: runStore,
      sessionLimits: env.AGENTPLANE_SAND_SESSION_LIMITS === "1",
      ...(runTools ? { tools: runTools } : {}),
      // Each try carries a token of Agent Plane's managed identity for the caller's audience.
      ...(callers ? { webhooks: { callers, token: managedIdentityTokens(env.AZURE_CLIENT_ID || undefined) } } : {}),
      inactivitySeconds: inactivity,
      retentionDays: retention,
      sandboxCleanup: cleanup,
      ...(env.AGENTPLANE_SAND_WEB_URL ? { sandWebUrl: env.AGENTPLANE_SAND_WEB_URL } : {}),
    };
    if (callers) console.error(`agentplane: run webhooks for ${callers.size} callers`);
  } else {
    console.warn("agentplane: no Sand (AGENTPLANE_SAND_URL or AGENTPLANE_FAKE_SAND=1): the conversation paths answer 503.");
  }

  // Wake Sand and Switchboard at the start and on a person's activity; keep them up while people use Agent Plane.
  const wake = wakeSettings(env);
  if (typeof wake === "string") {
    console.error(`agentplane: ${wake}`);
    await (handoff ? handoff.close() : db?.close());
    return 2;
  }
  let waker: Waker | undefined;
  if (wake) {
    const store = conversations?.store;
    waker = new Waker({ ...wake, turnActive: store ? () => store.hasRunningTurn(wake.turnMs) : undefined });
    console.error(
      `agentplane: wake ${wake.targets.map((target) => target.name).join(" and ")}: every ${wake.intervalMs / 1000} s while active (idle after ${wake.idleMs / 1000} s)`,
    );
  }

  const webDir = env.AGENTPLANE_WEB_DIR || join(import.meta.dir, "..", "web", "dist");
  // The deploy sets the image tag (v<version>); GET /v1/version and the platform status give the version without
  // the "v", as the other products do, so the dashboard compares it with the registered version.
  const version = (env.AGENTPLANE_VERSION || (await Bun.file(new URL("../package.json", import.meta.url)).json()).version).replace(/^v(?=\d)/, "");
  api = createApi({
    registry: () => registry,
    authenticate,
    config,
    conversations,
    runs,
    version,
    ...(orchestraAppId ? { orchestra: { appId: orchestraAppId } } : {}),
    web: webHandler(webDir),
    onActivity: waker ? () => waker.activity() : undefined,
  });
  if (conversations) {
    const store = conversations.store;
    const fillTeams = () => store.fillTeams((agentId) => registry.agents.get(agentId)?.team);
    const fill = () => void fillTeams().catch((error) => console.error("agentplane: the teams of old conversations were not filled:", error));
    if (handoff) handoff.onWriter(fill);
    else fill();
  }
  const port = Number(env.PORT ?? 8080);
  const hostname = env.AGENTPLANE_HOSTNAME || (dev ? "127.0.0.1" : "0.0.0.0");
  const server = Bun.serve({
    port,
    hostname,
    // More than the longest long poll (25 s).
    idleTimeout: 40,
    fetch: async (request) => {
      try {
        return await api(request);
      } catch (error) {
        console.error("agentplane: request failed:", error);
        return Response.json({ error: { code: "internal", message: "internal error" } }, { status: 500 });
      }
    },
  });
  // The platform dashboard (optional; never throws, not awaited).
  startPlatformStatus({
    version,
    agents: () => registry.agents.size,
    sand: !sand ? null : sand instanceof FakeSand ? "fake" : "sand",
  });
  // The sweep: active runs move on, resume and call back with no read. It stops when the replica scales to zero;
  // a caller that only takes webhooks needs a replica up while its runs are active (docs/runs.md, "Webhooks").
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  const sweepSeconds = Number(env.AGENTPLANE_RUN_SWEEP_SECONDS ?? 15);
  if (runs && Number.isFinite(sweepSeconds) && sweepSeconds > 0) {
    let sweeping = false;
    sweepTimer = setInterval(async () => {
      if (sweeping) return;
      sweeping = true;
      try {
        await api.sweepRuns();
      } catch (error) {
        console.error("agentplane: the run sweep failed:", error);
      } finally {
        sweeping = false;
      }
    }, sweepSeconds * 1000);
  }
  console.error(`agentplane: ${registry.agents.size} agents; web app from ${webDir}; listening on http://${hostname}:${port}`);
  waker?.start();
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(sweepTimer);
    waker?.stop();
    await handoff?.release();
    await Promise.race([server.stop(), Bun.sleep(5000)]);
    server.stop(true);
    await handoff?.close();
    if (!handoff) await db?.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return -1;
}

const [command, ...args] = process.argv.slice(2);
function agent(args: string[]): number {
  const result = agentCommand(args);
  if (result.err) process.stderr.write(result.err);
  if (result.out) process.stdout.write(result.out);
  return result.code;
}

const code =
  command === "check" ? check(args[0])
  : command === "agent" ? agent(args)
  : command === "serve" ? await serve()
  : (console.error("usage: agentplane check <folder> | agentplane agent new <id> ... | agentplane serve"), 2);
if (code >= 0) process.exit(code);
