import { parseArgs } from "node:util";
import { formatReport, runConformance } from "../agent-run-contract/src/conformance.ts";
import { type FetchLike, httpAgentRunClient } from "./client.ts";

// `bun run conformance --base-url <url> [options]`: the Agent Run API conformance suite against a host over HTTP
// (docs/specs/agent-run-api.md#conformance-suite). The token comes from an environment variable, never from the
// command line, and is never printed. Exit code 0 when every required scenario passes.

const USAGE = `usage: bun run conformance --base-url <url> [options]

  --base-url <url>          the host (the /v1/... paths are added)
  --agent <id>              agent with the suite's run persona (default: conformance)
  --persona <id>            the run persona (default: sum); register it from the contract's conformance/registry
  --token-env <NAME>        environment variable with the bearer token (default: AGENT_RUN_TOKEN; unset = no token)
  --header "<name>: <value>" extra header on every call (repeatable; e.g. Agent Plane's dev sign-in headers)
  --requested-by <id>       requestedBy on each run (user:<object id>)
  --wait <seconds>          long poll on each GET (0-25); also runs the long-poll scenario
  --run-timeout <seconds>   local deadline per run (default 900)
  --json                    print the report as JSON
`;

export interface CliIo {
  env: Record<string, string | undefined>;
  out: (s: string) => void;
  err: (s: string) => void;
  fetch?: FetchLike;
  clock?: { now(): Date };
  sleep?: (ms: number) => Promise<void>;
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  let values: ReturnType<typeof parse>["values"];
  try {
    values = parse(argv).values;
  } catch (err) {
    io.err(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  if (values.help || !values["base-url"]) {
    (values.help ? io.out : io.err)(USAGE);
    return values.help ? 0 : 2;
  }
  const headers: Record<string, string> = {};
  for (const h of values.header ?? []) {
    const i = h.indexOf(":");
    if (i <= 0) {
      io.err(`--header needs "name: value", got ${JSON.stringify(h)}`);
      return 2;
    }
    headers[h.slice(0, i).trim().toLowerCase()] = h.slice(i + 1).trim();
  }
  const tokenEnv = values["token-env"] ?? "AGENT_RUN_TOKEN";
  const token = io.env[tokenEnv];
  const client = httpAgentRunClient({
    baseUrl: values["base-url"],
    auth: token ? { type: "api-key", key: token } : { type: "none" },
    headers,
    ...(io.fetch ? { fetch: io.fetch } : {}),
  });
  const clock = io.clock ?? { now: () => new Date() };
  const report = await runConformance(client, {
    ...(values.agent ? { agent: values.agent } : {}),
    ...(values.persona ? { persona: values.persona } : {}),
    ...(values["requested-by"] ? { requestedBy: values["requested-by"] } : {}),
    ...(values.wait ? { waitSeconds: Number(values.wait) } : {}),
    runTimeoutMs: Number(values["run-timeout"] ?? 900) * 1000,
    clock,
    sleep: io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    log: values.json ? () => {} : io.err,
  });
  io.out(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
  return report.ok ? 0 : 1;
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    strict: true,
    options: {
      "base-url": { type: "string" },
      agent: { type: "string" },
      persona: { type: "string" },
      "token-env": { type: "string" },
      header: { type: "string", multiple: true },
      "requested-by": { type: "string" },
      wait: { type: "string" },
      "run-timeout": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2), {
    env: process.env,
    out: (s) => console.log(s),
    err: (s) => console.error(s),
  });
  process.exit(code);
}
