#!/usr/bin/env bun
/**
 * Exercise Agent Plane's handoff with Litestream 0.5.18 and Blob Storage.
 *
 *   bun run scripts/handoff-litestream.ts
 *   LITESTREAM_AZURE_ACCOUNT_KEY=... bun run scripts/handoff-litestream.ts --account <name> --container <name>
 *
 * The default uses Azurite in local Docker containers. The Azure mode uses a new replica prefix and removes its blobs
 * after the run. Both modes copy the repository into a temporary runner and execute the handoff and store tests there.
 */
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BlobServiceClient, StorageSharedKeyCredential } from "@azure/storage-blob";

const AZURITE_IMAGE = "mcr.microsoft.com/azure-storage/azurite:3.38.0";
const AZURITE_ACCOUNT = "devstoreaccount1";
/** The documented development key of Azurite, not a credential. */
const AZURITE_KEY = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

function docker(args: string[], options: { input?: string; quiet?: boolean; env?: Record<string, string | undefined> } = {}): number {
  const result = Bun.spawnSync(["docker", ...args], {
    stdin: options.input === undefined ? "ignore" : new TextEncoder().encode(options.input),
    stdout: options.quiet ? "ignore" : "inherit",
    stderr: "inherit",
    env: options.env ?? process.env,
  });
  return result.exitCode;
}

async function dockerfile(repo: string): Promise<string> {
  const image = await Bun.file(join(repo, "Dockerfile")).text();
  const start = image.indexOf("FROM debian:bookworm-slim AS litestream");
  const end = image.indexOf("\n\n", start);
  if (start < 0 || end < 0) throw new Error("Dockerfile has no Litestream stage");
  return [
    image.slice(start, end),
    "",
    "FROM oven/bun:1.3.14",
    "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*",
    "COPY --from=litestream /opt/litestream /opt/litestream",
    "ENV PATH=/opt/litestream:$PATH LITESTREAM_VFS=/opt/litestream/litestream.so",
    "",
  ].join("\n");
}

async function deletePrefix(endpoint: string, account: string, container: string, prefix: string, key: string): Promise<void> {
  const service = new BlobServiceClient(endpoint, new StorageSharedKeyCredential(account, key));
  const client = service.getContainerClient(container);
  for await (const blob of client.listBlobsFlat({ prefix })) {
    await client.deleteBlob(blob.name, { deleteSnapshots: "include" });
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { keep: { type: "boolean", default: false }, account: { type: "string" }, container: { type: "string" } } });
  if (Boolean(values.account) !== Boolean(values.container)) throw new Error("--account and --container must be used together");
  const azure = Boolean(values.account && values.container);
  const key = azure ? process.env.LITESTREAM_AZURE_ACCOUNT_KEY : AZURITE_KEY;
  if (!key) throw new Error("set LITESTREAM_AZURE_ACCOUNT_KEY for --account/--container mode");

  const account = azure ? values.account! : AZURITE_ACCOUNT;
  const container = azure ? values.container! : "sqlite";
  const suffix = `${process.pid}-${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const prefix = `agentplane-handoff-${suffix}`;
  const network = `agentplane-handoff-net-${suffix}`;
  const azurite = `agentplane-handoff-azurite-${suffix}`;
  const runner = `agentplane-handoff-runner-${suffix}`;
  const image = `agentplane-handoff-litestream:${suffix}`;
  const endpoint = azure ? `https://${account}.blob.core.windows.net` : `http://${azurite}:10000/${AZURITE_ACCOUNT}`;
  const replicaUrl = `abs://${account}@${container}/${prefix}${azure ? "" : `?endpoint=${endpoint}`}`;
  const repo = join(import.meta.dir, "..");
  let code = 1;
  try {
    if (docker(["build", "-t", image, "-"], { input: await dockerfile(repo) }) !== 0) throw new Error("docker build failed");
    if (!azure && docker(["network", "create", network], { quiet: true }) !== 0) throw new Error("docker network create failed");
    if (!azure && docker(["run", "-d", "--name", azurite, "--network", network, AZURITE_IMAGE, "azurite-blob", "--blobHost", "0.0.0.0", "--skipApiVersionCheck", "--loose"], { quiet: true }) !== 0) {
      throw new Error("Azurite did not start");
    }

    const script = [
      "set +e",
      "mkdir /w",
      "cd /repo && tar --exclude=node_modules --exclude=.git --exclude=.claude -cf - . | tar -xf - -C /w",
      "cd /w && bun install --frozen-lockfile >/dev/null",
      "install_code=$?",
      "if [ \"$install_code\" -eq 0 ]; then bun test test/handoff-import.test.ts test/handoff-litestream-sync.test.ts test/handoff-litestream.test.ts; test_code=$?; else test_code=$install_code; fi",
      "if [ \"$test_code\" -ne 0 ]; then exit \"$test_code\"; fi",
      "exit 0",
    ].join("\n");
    const runnerEnv: Record<string, string | undefined> = {
      ...process.env,
      AGENTPLANE_TEST_LITESTREAM: "1",
      AGENTPLANE_TEST_ACCOUNT: account,
      AGENTPLANE_TEST_CONTAINER: container,
      AGENTPLANE_TEST_PREFIX: prefix,
      LITESTREAM_REPLICA_URL: replicaUrl,
      LITESTREAM_AZURE_ACCOUNT_KEY: key,
    };
    if (azure) delete runnerEnv.AGENTPLANE_TEST_ENDPOINT;
    else runnerEnv.AGENTPLANE_TEST_ENDPOINT = endpoint;
    const dockerArgs = [
      "run", "--rm", "--name", runner,
      ...(azure ? [] : ["--network", network]),
      "-v", `${repo}:/repo:ro`,
      "-e", "AGENTPLANE_TEST_LITESTREAM",
      "-e", "AGENTPLANE_TEST_ACCOUNT",
      "-e", "AGENTPLANE_TEST_CONTAINER",
      "-e", "AGENTPLANE_TEST_PREFIX",
      ...(!azure ? ["-e", "AGENTPLANE_TEST_ENDPOINT"] : []),
      "-e", "LITESTREAM_REPLICA_URL",
      "-e", "LITESTREAM_AZURE_ACCOUNT_KEY",
      image, "sh", "-c", script,
    ];
    code = docker(dockerArgs, { env: runnerEnv });
  } catch (error) {
    console.error(`handoff-litestream: ${error instanceof Error ? error.message : error}`);
  } finally {
    if (!values.keep) {
      docker(["rm", "-f", runner, azurite], { quiet: true });
      if (!azure) docker(["network", "rm", network], { quiet: true });
      docker(["image", "rm", image], { quiet: true });
    }
    if (azure) {
      try {
        await deletePrefix(endpoint, account, container, prefix, key);
      } catch (error) {
        console.error(`handoff-litestream: could not delete the test prefix: ${error instanceof Error ? error.message : error}`);
        code = code === 0 ? 1 : code;
      }
    }
  }
  return code;
}

const exitCode = await main().catch((error) => {
  console.error(`handoff-litestream: ${error instanceof Error ? error.message : error}`);
  return 1;
});
process.exitCode = exitCode;
