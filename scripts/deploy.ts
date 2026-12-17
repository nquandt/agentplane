#!/usr/bin/env bun
/**
 * Deploy Agent Plane, in its own resource group (platform ADR 0008), in the deploy shape of platform
 * ADR 0010: infra/main.bicep declares the Azure resources; this script drives it.
 *
 *   bun scripts/deploy.ts --config <file>    deploy the app; its image must be in GHCR. The profile is required
 *   ... --tag v0.8.0                          the image tag (the release workflow gives the version tag)
 *   ... --build local                         build a missing image with the local docker buildx and push it (no CI)
 *   ... --base-only                           make or update the base resources only (the owner; the first time)
 *   ... --dry-run                             print the plan and run `az deployment group what-if`; change nothing
 *
 * The profile (JSON, outside the repository; examples/deploy-profile.json) has the tenant's values: there are no
 * defaults. A missing required field stops the deploy before any change, and names the field.
 *
 * The store: by default the SQLite file with the handoff library and Litestream (the share and the container "sqlite" of
 * the storage account). The other store, sqliteless (README, "The two stores"): the profile field
 * `store: { "url": "https://<host>/<db>/" }`. Its token is never in the profile: the deploy reads it from the variable
 * AGENTPLANE_DB_TOKEN (missing: exit 2, no change) and gives it to the app as a secret. With it, the app gets
 * AGENTPLANE_DB_URL and AGENTPLANE_DB_TOKEN and none of the file store's settings (no local file, replica, legacy file
 * or Litestream variables, no storage account key). The storage account and the share stay: the share has the agent
 * registry, and a rollback to the file store (a profile without store) uses the replica again. `--base-only` does not
 * read the store.
 *
 * Optional: PLATFORM_STATUS_KEY (a secret) and PLATFORM_DASHBOARD_IDS put Agent Plane's status on the platform
 * dashboard (src/status.ts). Without both, nothing changes. A webhook caller's `secretEnv` (profile `webhooks`) names a
 * variable that the deploy reads from its own environment and gives to the app as a container app secret.
 *
 * The deploy builds no image. The release workflow builds and pushes `ghcr.io/nquandt/agentplane:<tag>` with GitHub
 * Actions (job "image"), with the workflow's own token; without CI, `--build local` builds it here (Docker with buildx,
 * after `docker login ghcr.io`). A missing image stops the deploy before any change, with these two ways to get it. The
 * image is public (the app pulls it with no credential), so the deploy checks it anonymously.
 *
 * Needs: az (signed in), bun, git. The app deploy needs Contributor of the resource group.
 *
 * Everything is in the profile's resource group (for example rg-<product>): the environment "agentplane-env", the identity
 * "agentplane-id", the log workspace "agentplane-logs" and the storage account "agentplanest<suffix>". The storage
 * account has the file share "agentplane", mounted at /data: the SQLite file and the agent registry (/data/registry).
 * The nquandt/agents repository publishes the registry to the share and restarts the app (its workflow publish.yml);
 * the image has no registry.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parseWebhookCallers } from "../src/runs/webhooks.ts";

/** The fields of a profile that every deploy needs. */
export const REQUIRED_FIELDS = ["resourceGroup", "location", "tenantId", "clientId", "sandUrl", "sandAudience"] as const;
/** The optional string fields. Not set: the setting is off (or the app's default). */
export const OPTIONAL_FIELDS = ["switchboardUrl", "sandWebUrl", "runToolsGateway", "runToolsCaller", "sandSessionLimits", "runSandboxCleanup", "orchestraAppId"] as const;

/** One caller of run webhooks (docs/runs.md, "Webhooks"): no secret, only the name of the variable that holds it. */
export interface WebhookCallerSetting {
  caller: string;
  hosts: string[];
  audience: string;
  secretEnv?: string;
}

/**
 * A deploy profile (--config, JSON, outside the repository): identifiers only, never a credential. There are no
 * defaults: a new tenant gives its own values, and the POC gives its values in its profile (the secret
 * AGENTPLANE_POC_PROFILE of the GitHub environment poc). examples/deploy-profile.json has every field.
 */
export type Profile = { [K in (typeof REQUIRED_FIELDS)[number]]: string } & { [K in (typeof OPTIONAL_FIELDS)[number]]?: string } & {
  /** AGENTPLANE_WEBHOOKS, as JSON (a list), or the same list as a string. */
  webhooks?: WebhookCallerSetting[];
  /** The sqliteless store (AGENTPLANE_DB_URL). Not set: the file store. Never a token. */
  store?: { url: string };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Reads a profile. A missing required field, an unknown field, an empty value or a value that is not valid is refused
 * with a message that names the field. A profile without store takes store.url from AGENTPLANE_STORE_URL of env (the
 * release workflow's secret: a public or unreadable profile then does not name the host); the profile field wins, and
 * the same checks apply.
 */
export function readProfile(profile: unknown, env: Record<string, string | undefined> = {}): Profile {
  if (profile === undefined) {
    throw new Error(`a profile is required: --config <file> (JSON; examples/deploy-profile.json). It needs ${REQUIRED_FIELDS.join(", ")}`);
  }
  if (typeof profile !== "object" || profile === null || Array.isArray(profile)) throw new Error("the profile must be a JSON object");
  const known = new Set<string>([...REQUIRED_FIELDS, ...OPTIONAL_FIELDS, "webhooks", "store"]);
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(profile)) {
    if (!known.has(key)) throw new Error(`the profile has an unknown field "${key}"`);
    if (key === "webhooks") {
      result.webhooks = readWebhooks(value);
      continue;
    }
    if (key === "store") {
      result.store = { url: readStore(value) };
      continue;
    }
    if (typeof value !== "string" || value === "") throw new Error(`the profile field "${key}" must be a string that is not empty`);
    result[key] = value;
  }
  const envUrl = env.AGENTPLANE_STORE_URL?.trim();
  if (result.store === undefined && envUrl) {
    try {
      result.store = { url: readStore({ url: envUrl }) };
    } catch (error) {
      throw new Error(`AGENTPLANE_STORE_URL: ${(error as Error).message}`);
    }
  }
  const missing = REQUIRED_FIELDS.filter((key) => result[key] === undefined);
  if (missing.length > 0) throw new Error(`the profile has no ${missing.map((key) => `"${key}"`).join(", ")} (required; examples/deploy-profile.json)`);
  const read = result as Profile;
  if (!UUID.test(read.tenantId)) throw new Error('the profile field "tenantId" must be a GUID');
  if (!UUID.test(read.clientId)) throw new Error('the profile field "clientId" must be a GUID (the app ID of Agent Plane\'s API)');
  if (!/^https:\/\/[^\s/]+\/?$/.test(read.sandUrl)) throw new Error('the profile field "sandUrl" must be https://<host> (Sand\'s API)');
  if (read.switchboardUrl !== undefined && !/^https:\/\/[^\s/]+\/?$/.test(read.switchboardUrl)) throw new Error('the profile field "switchboardUrl" must be https://<host>');
  // Sand serves its web app under a path (https://<host>/app): the link is <sandWebUrl>/s/<session ID>.
  if (read.sandWebUrl !== undefined && (!/^https:\/\/[^\s/?#]+(\/[^\s?#]*)?$/.test(read.sandWebUrl) || /\/s\/*$/.test(read.sandWebUrl))) {
    throw new Error('the profile field "sandWebUrl" must be https://<host>[/<path>] (Sand\'s web app, for example https://<host>/app)');
  }
  if (!/^(api|https):\/\/\S+$/.test(read.sandAudience)) throw new Error('the profile field "sandAudience" must be api://<app ID> (or https://...) of Sand\'s API');
  if ((read.runToolsGateway === undefined) !== (read.runToolsCaller === undefined)) {
    throw new Error('the profile fields "runToolsGateway" and "runToolsCaller" go together: give both or neither');
  }
  if (read.runToolsCaller !== undefined && !/^service:[0-9a-f-]{36}$/i.test(read.runToolsCaller)) {
    throw new Error('the profile field "runToolsCaller" must be service:<app ID of Sand\'s managed identity>');
  }
  if (read.sandSessionLimits !== undefined && read.sandSessionLimits !== "1") throw new Error('the profile field "sandSessionLimits" must be "1" (or left out: off)');
  if (read.runSandboxCleanup !== undefined && read.runSandboxCleanup !== "delete" && read.runSandboxCleanup !== "keep") {
    throw new Error('the profile field "runSandboxCleanup" must be "delete" or "keep" (or left out: delete)');
  }
  if (read.orchestraAppId !== undefined && !UUID.test(read.orchestraAppId)) {
    throw new Error('the profile field "orchestraAppId" must be a GUID (the app ID of Orchestra\'s service identity)');
  }
  return read;
}

/** The profile field store: { "url": "https://<host>/<db>/" }, the sqliteless database. A token is refused. */
function readStore(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error('the profile field "store" must be an object { "url": "https://<host>/<db>/" }');
  for (const key of Object.keys(value)) {
    if (key === "token" || key === "authToken") {
      throw new Error(`the profile field "store.${key}" is refused: the token is never in the profile; give it in the environment variable AGENTPLANE_DB_TOKEN`);
    }
    if (key !== "url") throw new Error(`the profile field "store" has an unknown field "${key}"`);
  }
  const text = (value as { url?: unknown }).url;
  let url: URL;
  try {
    if (typeof text !== "string") throw new Error();
    url = new URL(text);
  } catch {
    throw new Error('the profile field "store.url" must be the HTTPS URL of the sqliteless database, for example "https://<host>/agentplane/"');
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || text.includes("?") || text.includes("#")) {
    throw new Error('the profile field "store.url" must be an HTTPS URL without credentials, query or fragment');
  }
  if (url.pathname === "/" || !url.pathname.endsWith("/")) {
    throw new Error('the profile field "store.url" must name the database with a path that ends with "/", for example "https://<host>/agentplane/"');
  }
  return text as string;
}

/**
 * The sqliteless store of the deploy: the profile's store.url and the token from the deploy's environment
 * (AGENTPLANE_DB_TOKEN; the release workflow gives the secret). Null for the file store and for --base-only. A missing
 * token is a StoreTokenError (exit 2). The token is never in a message.
 */
export function storeSettings(profile: Profile, env: Record<string, string | undefined>, baseOnly: boolean): { url: string; token: string } | null {
  if (!profile.store || baseOnly) return null;
  const token = env.AGENTPLANE_DB_TOKEN?.trim() ?? "";
  if (!token) {
    throw new StoreTokenError(
      "the profile sets store.url (sqliteless), but the environment variable AGENTPLANE_DB_TOKEN is missing or empty: set it to the bearer token of the database (it is never in the profile)",
    );
  }
  return { url: profile.store.url, token };
}

/** The deploy's environment has no token for the profile's store: exit 2, before any change. */
export class StoreTokenError extends Error {}

/** The webhooks of a profile: a list (or its JSON text) of { caller, hosts, audience, secretEnv? }; never a secret. */
function readWebhooks(value: unknown): WebhookCallerSetting[] {
  let list = value;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      throw new Error('the profile field "webhooks" is not JSON');
    }
  }
  if (!Array.isArray(list)) throw new Error('the profile field "webhooks" must be a list of { caller, hosts, audience, secretEnv? }');
  const fields = new Set(["caller", "hosts", "audience", "secretEnv"]);
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error('the profile field "webhooks" must be a list of objects');
    for (const key of Object.keys(entry)) {
      if (!fields.has(key)) throw new Error(`the profile field "webhooks" has an unknown field "${key}" (a secret goes in a variable named by secretEnv, never in the profile)`);
    }
    const secretEnv = (entry as { secretEnv?: unknown }).secretEnv;
    if (secretEnv !== undefined && (typeof secretEnv !== "string" || !ENV_NAME.test(secretEnv))) {
      throw new Error('the profile field "webhooks": secretEnv must be the name of an environment variable (letters, digits, _)');
    }
  }
  // The rest of the checks are the app's own (src/runs/webhooks.ts), with a stand-in secret: the real one is checked
  // at the deploy (webhookSettings), from the deploy's environment.
  const standIn = Object.fromEntries(list.flatMap((entry) => (entry.secretEnv ? [[entry.secretEnv, `whsec_${btoa("x".repeat(32))}`]] : [])));
  const parsed = parseWebhookCallers(JSON.stringify(list), standIn);
  if (typeof parsed === "string") throw new Error(`the profile field "webhooks": ${parsed.replace(/^AGENTPLANE_WEBHOOKS: /, "")}`);
  return list as WebhookCallerSetting[];
}

/** A webhook secret for the container app: the variable it sets, the name of the container app secret, the value. */
export interface WebhookSecret {
  env: string;
  secret: string;
  value: string;
}

/**
 * AGENTPLANE_WEBHOOKS of the profile, and the secrets that its secretEnv names, read from the deploy's environment
 * (never from the profile). A missing or invalid secret stops the deploy; the message names the variable only.
 */
export function webhookSettings(profile: Profile, env: Record<string, string | undefined>): { json: string; secrets: WebhookSecret[] } {
  if (!profile.webhooks || profile.webhooks.length === 0) return { json: "", secrets: [] };
  const json = JSON.stringify(profile.webhooks);
  const parsed = parseWebhookCallers(json, env);
  if (typeof parsed === "string") throw new Error(`${parsed} (the deploy reads each secretEnv from its own environment)`);
  const names = [...new Set(profile.webhooks.flatMap((entry) => (entry.secretEnv ? [entry.secretEnv] : [])))];
  return { json, secrets: names.map((name, index) => ({ env: name, secret: `webhook-secret-${index + 1}`, value: env[name]! })) };
}

export interface Options {
  tag?: string;
  /** "local": build a missing image with the local docker buildx and push it. */
  build?: "local";
  baseOnly: boolean;
  dryRun: boolean;
  config?: string;
}

export function parseArgs(argv: string[]): Options {
  const options: Options = { baseOnly: false, dryRun: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const value = () => {
      const next = argv[++index];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === "--tag") options.tag = value();
    else if (arg === "--config") options.config = value();
    else if (arg === "--build") {
      if (value() !== "local") throw new Error("--build must be local (a build with the local docker buildx); CI builds the image otherwise");
      options.build = "local";
    }
    else if (arg === "--base-only") options.baseOnly = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else throw new Error(`unknown option ${arg}`);
  }
  return options;
}

/**
 * The command of a local build and push (`--build local`): `docker buildx` for linux/amd64, one image manifest (no
 * provenance or SBOM attestation, so the image is one manifest with one tag).
 */
export function localBuildCommand(image: string): string[] {
  return ["docker", "buildx", "build", "--platform", "linux/amd64", "--provenance=false", "--sbom=false", "--tag", image, "--push", "."];
}

/** The image repository in the GitHub Container Registry. The same as imageRepository in infra/main.bicep. */
export const IMAGE_REPOSITORY = "ghcr.io/nquandt/agentplane";

/**
 * True when GHCR has the tag. The image is public, so an anonymous token reads it; a private image answers no token
 * and counts as missing (the deploy then stops with the message below).
 */
export async function imageInRegistry(tag: string): Promise<boolean> {
  const repository = IMAGE_REPOSITORY.slice("ghcr.io/".length);
  const token = await fetch(`https://ghcr.io/token?scope=repository:${repository}:pull`).then(
    (response) => (response.ok ? (response.json() as Promise<{ token?: string }>) : null),
    () => null,
  );
  if (!token?.token) return false;
  return fetch(`https://ghcr.io/v2/${repository}/manifests/${tag}`, {
    method: "HEAD",
    headers: { Authorization: `Bearer ${token.token}`, Accept: "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json" },
  }).then((response) => response.status === 200, () => false);
}

/** The text of a missing image: how to get it. */
export function missingImageMessage(image: string): string {
  return (
    `the image ${image} is not in the GitHub Container Registry (or it is private). The deploy does not build images. Get it one of two ways:\n` +
    `  - GitHub Actions: the workflow release.yml (a tag push, or a manual run on the tag: gh workflow run release.yml --ref <tag> -f tag=<tag>) builds and pushes it (job "image");\n` +
    `  - this computer, with Docker and buildx: run docker login ghcr.io, then the deploy again with --build local.`
  );
}

/** The storage account name with a suffix: the first 8 hex of sha256("<subscription>/<group>") (as the old deploy-poc.sh). */
export function resourceNames(subscription: string, resourceGroup: string) {
  const suffix = createHash("sha256").update(`${subscription}/${resourceGroup}`).digest("hex").slice(0, 8);
  return { storage: `agentplanest${suffix}` };
}

/**
 * The platform status settings (nquandt/platform ADR 0009): lower case, no spaces. Both valid, or null (status off).
 * `warning` is set when one of them is given but they are not valid.
 */
export function statusSettings(key: string | undefined, ids: string | undefined): { key: string; ids: string } | { warning?: string } {
  if (!key || !ids) return {};
  const clean = (text: string) => text.replace(/\s/g, "").toLowerCase();
  const k = clean(key);
  const i = clean(ids);
  if (/^[0-9a-f]{64}$/.test(k) && /^[0-9a-f]{64}(,[0-9a-f]{64})*$/.test(i)) return { key: k, ids: i };
  return { warning: "PLATFORM_STATUS_KEY (64 hex) or PLATFORM_DASHBOARD_IDS (64 hex each, commas) is not valid; platform status off" };
}

/** The parameters of infra/main.bicep, as an ARM parameters file. */
export function templateParameters(input: {
  profile: Profile;
  names: { storage: string };
  baseOnly: boolean;
  tag: string;
  status: { key: string; ids: string } | null;
  webhooks?: { json: string; secrets: WebhookSecret[] };
  /** The sqliteless store (storeSettings). Not set: the file store, and no store parameter (the file as before). */
  store?: { url: string; token: string } | null;
}): Record<string, { value: string | boolean | { list: WebhookSecret[] } }> {
  const { profile, names } = input;
  const parameters: Record<string, string | boolean | { list: WebhookSecret[] }> = {
    location: profile.location,
    storageName: names.storage,
    deployBase: input.baseOnly,
    deployApp: !input.baseOnly,
    imageTag: input.tag,
    tenantId: profile.tenantId,
    clientId: profile.clientId,
    sandUrl: profile.sandUrl,
    sandAudience: profile.sandAudience,
    switchboardUrl: profile.switchboardUrl ?? "",
    sandWebUrl: profile.sandWebUrl ?? "",
    runToolsGateway: profile.runToolsGateway ?? "",
    runToolsCaller: profile.runToolsCaller ?? "",
    sandSessionLimits: profile.sandSessionLimits ?? "",
    runSandboxCleanup: profile.runSandboxCleanup ?? "",
    orchestraAppId: profile.orchestraAppId ?? "",
    webhooks: input.webhooks?.json ?? "",
    webhookSecrets: { list: input.webhooks?.secrets ?? [] },
    platformStatusKey: input.status?.key ?? "",
    platformDashboardIds: input.status?.ids ?? "",
  };
  if (input.store) {
    parameters.dbUrl = input.store.url;
    parameters.dbToken = input.store.token;
  }
  return Object.fromEntries(Object.entries(parameters).map(([name, value]) => [name, { value }]));
}

async function run(command: string[], options: { allowFailure?: boolean } = {}): Promise<string> {
  const full = process.platform === "win32" && command[0] === "az" ? ["cmd", "/c", ...command] : command;
  const child = Bun.spawn(full, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0 && !options.allowFailure) throw new Error(`${command.slice(0, 4).join(" ")} failed:\n${err.trim()}`);
  return code === 0 ? out.trim() : "";
}
const az = (args: string[], options?: { allowFailure?: boolean }) => run(["az", ...args], options);

async function main(argv: string[]): Promise<number> {
  const options = parseArgs(argv);
  const raw: unknown = options.config ? await Bun.file(options.config).json() : undefined;
  const profile = readProfile(raw, process.env);
  // A URL from AGENTPLANE_STORE_URL (a secret) is not printed.
  const storeFromEnv = profile.store !== undefined && (raw as { store?: unknown }).store === undefined;
  const webhooks = options.baseOnly ? undefined : webhookSettings(profile, process.env);
  let store: { url: string; token: string } | null;
  try {
    store = storeSettings(profile, process.env, options.baseOnly);
  } catch (error) {
    if (!(error instanceof StoreTokenError)) throw error;
    console.error(`deploy: ${error.message}`);
    return 2;
  }
  const root = join(import.meta.dir, "..");
  process.chdir(root);
  const rg = ["--resource-group", profile.resourceGroup];

  if (!options.dryRun && (await run(["git", "status", "--porcelain", "--untracked-files=no"])) !== "") {
    throw new Error("the checkout has uncommitted changes; commit them first");
  }
  const subscription = await az(["account", "show", "--query", "id", "-o", "tsv"]);
  const names = resourceNames(subscription, profile.resourceGroup);
  const version = ((await Bun.file("package.json").json()) as { version: string }).version;
  const tag = options.tag ?? `${version}-${await run(["git", "rev-parse", "--short", "HEAD"])}`;
  const status = statusSettings(process.env.PLATFORM_STATUS_KEY, process.env.PLATFORM_DASHBOARD_IDS);
  if ("warning" in status && status.warning) console.error(`deploy: ${status.warning}`);
  const statusOn = "key" in status ? status : null;

  console.log(`deploy: ${options.baseOnly ? "base resources" : `app ${tag}`} in ${profile.resourceGroup} (storage ${names.storage})`);
  if (statusOn) console.log(`deploy: platform status on (dashboard IDs: ${statusOn.ids})`);
  if (store) console.log(`deploy: the store is sqliteless at ${storeFromEnv ? "the URL of AGENTPLANE_STORE_URL" : store.url} (the token is a secret of the app); the storage account and the share stay (the registry; a rollback)`);
  if (webhooks?.json) console.log(`deploy: run webhooks for ${profile.webhooks!.length} caller(s), ${webhooks.secrets.length} secret(s) by name: ${webhooks.secrets.map((s) => s.env).join(", ") || "none"}`);

  if (options.baseOnly) {
    if (!options.dryRun) await az(["group", "create", "-n", profile.resourceGroup, "-l", profile.location, "--tags", "product=agentplane", "-o", "none"]);
  } else if (!options.dryRun) {
    const image = `${IMAGE_REPOSITORY}:${tag}`;
    if (await imageInRegistry(tag)) {
      console.log(`deploy: the image ${image} is in GHCR`);
    } else if (options.build === "local") {
      console.log(`deploy: --build local: build ${image} with docker buildx and push it (docker login ghcr.io first)`);
      const child = Bun.spawn(localBuildCommand(image), { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
      if ((await child.exited) !== 0) throw new Error(`the local build of ${image} failed (docker buildx)`);
    } else {
      throw new Error(missingImageMessage(image));
    }
  }

  // A relative path: az on Windows does not read a POSIX path. The file has the status key, the webhook secrets and the
  // store's token:
  // remove it in every case.
  const parametersFile = `.deploy-parameters-${crypto.randomUUID()}.json`;
  const parameters = templateParameters({ profile, names, baseOnly: options.baseOnly, tag, status: statusOn, webhooks, store });
  await Bun.write(parametersFile, JSON.stringify({ $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#", contentVersion: "1.0.0.0", parameters }));
  try {
    const deployment = [...rg, "--name", options.baseOnly ? "agentplane-base" : "agentplane-app", "--template-file", "infra/main.bicep", "--parameters", `@${parametersFile}`];
    if (options.dryRun) {
      console.log(await az(["deployment", "group", "what-if", ...deployment, "--no-pretty-print", "--query", "changes[].{change:changeType, resource:resourceId}", "-o", "table"]));
      return 0;
    }
    const fqdn = await az(["deployment", "group", "create", ...deployment, "--query", "properties.outputs.fqdn.value", "-o", "tsv"]);
    if (options.baseOnly) {
      console.log("deploy: base resources are ready");
      return 0;
    }
    console.log(`deploy: https://${fqdn} (${tag})`);
    for (let attempt = 0; attempt < 30; attempt++) {
      const healthy = await fetch(`https://${fqdn}/healthz`).then((response) => response.ok, () => false);
      if (healthy) {
        console.log("deploy: healthy");
        return 0;
      }
      await Bun.sleep(5000);
    }
    console.error("deploy: /healthz did not answer (is the agent registry published? see nquandt/agents publish.yml)");
    return 1;
  } finally {
    await Bun.file(parametersFile).delete();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`deploy: ${(error as Error).message}`);
      process.exit(1);
    },
  );
}
