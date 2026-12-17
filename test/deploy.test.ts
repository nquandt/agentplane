import { describe, expect, test } from "bun:test";
import {
  IMAGE_REPOSITORY,
  localBuildCommand,
  missingImageMessage,
  parseArgs,
  readProfile,
  REQUIRED_FIELDS,
  resourceNames,
  statusSettings,
  storeSettings,
  StoreTokenError,
  templateParameters,
  webhookSettings,
  type Profile,
} from "../scripts/deploy.ts";
import example from "../examples/deploy-profile.json";
import fileStoreBaseline from "./fixtures/deploy-parameters-file-store.json";

const HEX = "a".repeat(64);
const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
const PROFILE: Profile = {
  resourceGroup: "rg-test",
  location: "westeurope",
  tenantId: "00000000-0000-0000-0000-000000000001",
  clientId: "00000000-0000-0000-0000-000000000002",
  sandUrl: "https://sand.example",
  sandAudience: "api://00000000-0000-0000-0000-000000000003",
};
const CALLER = "service:00000000-0000-0000-0000-000000000004";
const HOOK = { caller: CALLER, hosts: ["hooks.example"], audience: "api://00000000-0000-0000-0000-000000000005" };
const NAMES = { storage: "agentplanestx" };

describe("scripts/deploy.ts", () => {
  test("parseArgs takes the flags and refuses an unknown one or a missing value", () => {
    expect(parseArgs(["--tag", "v1.0.0", "--dry-run"])).toEqual({ tag: "v1.0.0", baseOnly: false, dryRun: true });
    expect(parseArgs(["--base-only", "--config", "p.json"])).toEqual({ baseOnly: true, dryRun: false, config: "p.json" });
    expect(() => parseArgs(["--tag"])).toThrow("--tag needs a value");
    expect(() => parseArgs(["--tag", "--dry-run"])).toThrow("--tag needs a value");
    expect(() => parseArgs(["--fast"])).toThrow("unknown option --fast");
  });

  test("--build local is the only build; the deploy itself builds nothing in Azure", () => {
    expect(parseArgs(["--tag", "v1.0.0", "--build", "local"])).toEqual({ tag: "v1.0.0", build: "local", baseOnly: false, dryRun: false });
    expect(() => parseArgs(["--build", "acr"])).toThrow("--build must be local");
    expect(() => parseArgs(["--build"])).toThrow("--build needs a value");
    expect(localBuildCommand("ghcr.io/nquandt/agentplane:v1.0.0")).toEqual([
      "docker", "buildx", "build", "--platform", "linux/amd64", "--provenance=false", "--sbom=false", "--tag", "ghcr.io/nquandt/agentplane:v1.0.0", "--push", ".",
    ]);
    const message = missingImageMessage("ghcr.io/nquandt/agentplane:v1.0.0");
    expect(message).toContain("release.yml");
    expect(message).toContain("--build local");
    expect(message).toContain("docker login ghcr.io");
  });

  test("the image is in the GitHub Container Registry, not in an Azure registry", () => {
    expect(IMAGE_REPOSITORY).toBe("ghcr.io/nquandt/agentplane");
  });

  test("readProfile: no defaults; a missing required field is named", () => {
    expect(() => readProfile(undefined)).toThrow("a profile is required: --config <file>");
    expect(readProfile(PROFILE)).toEqual(PROFILE);
    for (const field of REQUIRED_FIELDS) {
      const rest: Record<string, unknown> = { ...PROFILE };
      delete rest[field];
      expect(() => readProfile(rest)).toThrow(`the profile has no "${field}"`);
    }
    expect(() => readProfile({})).toThrow('"resourceGroup", "location", "tenantId", "clientId", "sandUrl", "sandAudience"');
  });

  test("readProfile refuses an unknown field, an empty value and a value that is not valid", () => {
    expect(() => readProfile({ ...PROFILE, password: "x" })).toThrow('unknown field "password"');
    expect(() => readProfile({ ...PROFILE, location: "" })).toThrow('"location" must be a string');
    expect(() => readProfile([])).toThrow("JSON object");
    expect(() => readProfile({ ...PROFILE, tenantId: "contoso" })).toThrow('"tenantId" must be a GUID');
    expect(() => readProfile({ ...PROFILE, sandUrl: "http://sand.example" })).toThrow('"sandUrl" must be https://<host>');
    expect(() => readProfile({ ...PROFILE, sandWebUrl: "http://sand.example" })).toThrow('"sandWebUrl" must be https://<host>');
    expect(() => readProfile({ ...PROFILE, sandWebUrl: "https://sand.example/s/" })).toThrow('"sandWebUrl" must be https://<host>');
    expect(() => readProfile({ ...PROFILE, sandWebUrl: "https://sand.example/app?x=1" })).toThrow('"sandWebUrl" must be https://<host>');
    expect(readProfile({ ...PROFILE, sandWebUrl: "https://sand.example" }).sandWebUrl).toBe("https://sand.example");
    expect(readProfile({ ...PROFILE, sandWebUrl: "https://sand.example/app" }).sandWebUrl).toBe("https://sand.example/app");
    expect(() => readProfile({ ...PROFILE, runToolsGateway: "agentplane" })).toThrow("give both or neither");
    expect(() => readProfile({ ...PROFILE, runToolsGateway: "agentplane", runToolsCaller: "sand" })).toThrow('"runToolsCaller" must be service:');
    expect(() => readProfile({ ...PROFILE, sandSessionLimits: "on" })).toThrow('"sandSessionLimits" must be "1"');
    expect(() => readProfile({ ...PROFILE, runSandboxCleanup: "never" })).toThrow('"runSandboxCleanup" must be "delete" or "keep"');
    expect(readProfile({ ...PROFILE, runSandboxCleanup: "keep" }).runSandboxCleanup).toBe("keep");
    expect(() => readProfile({ ...PROFILE, orchestraAppId: "orchestra" })).toThrow('"orchestraAppId" must be a GUID');
    expect(readProfile({ ...PROFILE, orchestraAppId: "00000000-0000-0000-0000-0000000000f1" }).orchestraAppId).toBe("00000000-0000-0000-0000-0000000000f1");
  });

  test("readProfile: webhooks are a list (or its JSON) with the app's checks, and never a secret", () => {
    expect(readProfile({ ...PROFILE, webhooks: [HOOK] }).webhooks).toEqual([HOOK]);
    expect(readProfile({ ...PROFILE, webhooks: JSON.stringify([HOOK]) }).webhooks).toEqual([HOOK]);
    expect(() => readProfile({ ...PROFILE, webhooks: "{" })).toThrow('"webhooks" is not JSON');
    expect(() => readProfile({ ...PROFILE, webhooks: [{ ...HOOK, secret: SECRET }] })).toThrow('unknown field "secret"');
    expect(() => readProfile({ ...PROFILE, webhooks: [{ ...HOOK, secretEnv: "not a name" }] })).toThrow("secretEnv must be the name of an environment variable");
    expect(() => readProfile({ ...PROFILE, webhooks: [{ ...HOOK, audience: "api://x/.default" }] })).toThrow('without "/.default"');
    expect(() => readProfile({ ...PROFILE, webhooks: [{ ...HOOK, caller: "footing" }] })).toThrow("caller must be service:<app ID>");
  });

  test("examples/deploy-profile.json is a valid profile with every field", () => {
    const read = readProfile(example);
    expect(read.webhooks?.[0]?.secretEnv).toBe("AGENTPLANE_WEBHOOK_SECRET_FOOTING");
    expect(Object.keys(example).sort()).toEqual([
      "clientId", "location", "orchestraAppId", "resourceGroup", "runSandboxCleanup", "runToolsCaller", "runToolsGateway", "sandAudience", "sandSessionLimits", "sandUrl", "sandWebUrl", "switchboardUrl", "tenantId", "webhooks",
    ]);
  });

  test("webhookSettings reads each named secret from the deploy's environment; the message never has a value", () => {
    expect(webhookSettings(PROFILE, {})).toEqual({ json: "", secrets: [] });
    const profile = readProfile({ ...PROFILE, webhooks: [{ ...HOOK, secretEnv: "HOOK_SECRET" }, { ...HOOK, caller: "service:00000000-0000-0000-0000-000000000006" }] });
    const settings = webhookSettings(profile, { HOOK_SECRET: SECRET });
    expect(JSON.parse(settings.json)).toEqual(profile.webhooks!);
    expect(settings.secrets).toEqual([{ env: "HOOK_SECRET", secret: "webhook-secret-1", value: SECRET }]);
    expect(() => webhookSettings(profile, {})).toThrow("the variable HOOK_SECRET");
    const bad = "whsec_c2hvcnQ=";
    let message = "";
    try {
      webhookSettings(profile, { HOOK_SECRET: bad });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("HOOK_SECRET");
    expect(message).not.toContain(bad);
  });

  test("resourceNames keeps the names of the old deploy-poc.sh (sha256 of <subscription>/<group>)", () => {
    // printf '%s/%s' 00000000-0000-0000-0000-000000000000 rg-agentplane | sha256sum | cut -c1-8
    expect(resourceNames("00000000-0000-0000-0000-000000000000", "rg-agentplane")).toEqual({
      storage: "agentplanest697854e9",
    });
  });

  test("statusSettings: both valid (cleaned), or off; a bad value gives a warning", () => {
    expect(statusSettings(undefined, undefined)).toEqual({});
    expect(statusSettings(HEX, undefined)).toEqual({});
    expect(statusSettings(` ${HEX.toUpperCase()} `, `${HEX}, ${"b".repeat(64)}`)).toEqual({ key: HEX, ids: `${HEX},${"b".repeat(64)}` });
    expect(statusSettings("abc", HEX)).toHaveProperty("warning");
  });

  test("templateParameters: base mode deploys no app; app mode has the tag and the status", () => {
    const base = templateParameters({ profile: PROFILE, names: NAMES, baseOnly: true, tag: "v1", status: null });
    expect(base.deployBase).toEqual({ value: true });
    expect(base.deployApp).toEqual({ value: false });
    expect(base.platformStatusKey).toEqual({ value: "" });
    const app = templateParameters({ profile: PROFILE, names: NAMES, baseOnly: false, tag: "v1", status: { key: HEX, ids: HEX } });
    expect(app.deployBase).toEqual({ value: false });
    expect(app.deployApp).toEqual({ value: true });
    expect(app.imageTag).toEqual({ value: "v1" });
    expect(app.platformStatusKey).toEqual({ value: HEX });
    expect(app).not.toHaveProperty("registryName");
    expect(app).not.toHaveProperty("acrPullAssignmentName");
    // The optional settings not in the profile are empty: the template leaves their variables out.
    for (const name of ["switchboardUrl", "sandWebUrl", "runToolsGateway", "runToolsCaller", "sandSessionLimits", "runSandboxCleanup", "orchestraAppId", "webhooks"]) {
      expect(app[name]).toEqual({ value: "" });
    }
    expect(app.webhookSecrets).toEqual({ value: { list: [] } });
  });

  test("templateParameters carries the Sand web app's URL", () => {
    const app = templateParameters({ profile: readProfile({ ...PROFILE, sandWebUrl: "https://sand.example" }), names: NAMES, baseOnly: false, tag: "v1", status: null });
    expect(app.sandWebUrl).toEqual({ value: "https://sand.example" });
  });

  test("the template sets AGENTPLANE_SAND_WEB_URL only when sandWebUrl is not empty", async () => {
    const template = await Bun.file(new URL("../infra/main.bicep", import.meta.url)).text();
    expect(template).toContain("empty(sandWebUrl) ? [] : [{ name: 'AGENTPLANE_SAND_WEB_URL', value: sandWebUrl }]");
  });

  test("templateParameters carries the run cleanup, the webhooks and their secrets", () => {
    const profile = readProfile({ ...PROFILE, runSandboxCleanup: "keep", webhooks: [{ ...HOOK, secretEnv: "HOOK_SECRET" }] });
    const webhooks = webhookSettings(profile, { HOOK_SECRET: SECRET });
    const app = templateParameters({ profile, names: NAMES, baseOnly: false, tag: "v1", status: null, webhooks });
    expect(app.runSandboxCleanup).toEqual({ value: "keep" });
    expect(app.webhooks).toEqual({ value: JSON.stringify([{ ...HOOK, secretEnv: "HOOK_SECRET" }]) });
    expect(app.webhookSecrets).toEqual({ value: { list: [{ env: "HOOK_SECRET", secret: "webhook-secret-1", value: SECRET }] } });
  });

  test("the template has a parameter for each one that templateParameters gives", async () => {
    const template = await Bun.file(new URL("../infra/main.bicep", import.meta.url)).text();
    const declared = new Set([...template.matchAll(/^param (\w+) /gm)].map((match) => match[1]));
    const given = templateParameters({ profile: readProfile({ ...PROFILE, store: { url: DB_URL } }), names: NAMES, baseOnly: false, tag: "v1", status: null, store: { url: DB_URL, token: "t" } });
    for (const name of Object.keys(given)) expect(declared.has(name)).toBe(true);
  });
});

const DB_URL = "https://sqliteless.example.test/agentplane/";

describe("the sqliteless store", () => {
  // A profile without store: the parameters file is the same as before the sqliteless store. The fixture was written
  // by templateParameters before the change (the example profile, with the webhooks, the status and base mode).
  test("without store the deploy is unchanged: the parameters equal the baseline", () => {
    const profile = readProfile(example);
    const webhooks = webhookSettings(profile, { AGENTPLANE_WEBHOOK_SECRET_FOOTING: `whsec_${btoa("0123456789abcdef0123456789abcdef")}` });
    const names = { storage: "agentplanest00000000" };
    expect(storeSettings(profile, { AGENTPLANE_DB_TOKEN: "ignored" }, false)).toBeNull();
    const app = templateParameters({ profile, names, baseOnly: false, tag: "v1.2.3", status: { key: "a".repeat(64), ids: "b".repeat(64) }, webhooks, store: null });
    const base = templateParameters({ profile, names, baseOnly: true, tag: "v1.2.3", status: null });
    expect(JSON.stringify(app, null, 2)).toBe(JSON.stringify(fileStoreBaseline.app, null, 2));
    expect(JSON.stringify(base, null, 2)).toBe(JSON.stringify(fileStoreBaseline.base, null, 2));
  });

  test("store.url: HTTPS, no credentials, query or fragment, a database path that ends with /", () => {
    expect(readProfile({ ...PROFILE, store: { url: DB_URL } }).store).toEqual({ url: DB_URL });
    const bad = (store: unknown) => () => readProfile({ ...PROFILE, store });
    expect(bad("sqliteless")).toThrow('"store" must be an object');
    expect(bad({ url: DB_URL, token: "t" })).toThrow('"store.token" is refused');
    expect(bad({ url: DB_URL, authToken: "t" })).toThrow('"store.authToken" is refused');
    expect(bad({ url: DB_URL, other: 1 })).toThrow('unknown field "other"');
    expect(bad({})).toThrow('"store.url" must be the HTTPS URL');
    expect(bad({ url: "http://sqliteless.example.test/agentplane/" })).toThrow("without credentials, query or fragment");
    expect(bad({ url: "https://u:p@sqliteless.example.test/agentplane/" })).toThrow("without credentials, query or fragment");
    expect(bad({ url: `${DB_URL}?a=1` })).toThrow("without credentials, query or fragment");
    expect(bad({ url: `${DB_URL}#f` })).toThrow("without credentials, query or fragment");
    expect(bad({ url: "https://sqliteless.example.test/" })).toThrow('a path that ends with "/"');
    expect(bad({ url: "https://sqliteless.example.test/agentplane" })).toThrow('a path that ends with "/"');
  });

  test("store.url from AGENTPLANE_STORE_URL when the profile has no store; the profile field wins", () => {
    expect(readProfile(PROFILE, { AGENTPLANE_STORE_URL: ` ${DB_URL} ` }).store).toEqual({ url: DB_URL });
    expect(readProfile(PROFILE, { AGENTPLANE_STORE_URL: "" }).store).toBeUndefined();
    expect(readProfile(PROFILE, { AGENTPLANE_STORE_URL: "  " }).store).toBeUndefined();
    const other = "https://other.example.test/agentplane/";
    expect(readProfile({ ...PROFILE, store: { url: other } }, { AGENTPLANE_STORE_URL: DB_URL }).store).toEqual({ url: other });
    expect(() => readProfile(PROFILE, { AGENTPLANE_STORE_URL: "http://sqliteless.example.test/agentplane/" })).toThrow("AGENTPLANE_STORE_URL: ");
    expect(() => readProfile(PROFILE, { AGENTPLANE_STORE_URL: "http://sqliteless.example.test/agentplane/" })).toThrow("HTTPS URL");
    // With the env URL the token is required as with the profile field (exit 2).
    expect(() => storeSettings(readProfile(PROFILE, { AGENTPLANE_STORE_URL: DB_URL }), {}, false)).toThrow(StoreTokenError);
  });

  test("the token only from AGENTPLANE_DB_TOKEN; missing: StoreTokenError (exit 2); --base-only does not read it", () => {
    const profile = readProfile({ ...PROFILE, store: { url: DB_URL } });
    expect(storeSettings(profile, { AGENTPLANE_DB_TOKEN: " tok " }, false)).toEqual({ url: DB_URL, token: "tok" });
    expect(() => storeSettings(profile, {}, false)).toThrow(StoreTokenError);
    expect(() => storeSettings(profile, { AGENTPLANE_DB_TOKEN: " " }, false)).toThrow("AGENTPLANE_DB_TOKEN is missing or empty");
    expect(storeSettings(profile, {}, true)).toBeNull();
  });

  test("templateParameters gives dbUrl and the secret dbToken; the template swaps the file store for them", async () => {
    const profile = readProfile({ ...PROFILE, store: { url: DB_URL } });
    const app = templateParameters({ profile, names: NAMES, baseOnly: false, tag: "v1", status: null, store: { url: DB_URL, token: "tok" } });
    expect(app.dbUrl).toEqual({ value: DB_URL });
    expect(app.dbToken).toEqual({ value: "tok" });
    const template = await Bun.file(new URL("../infra/main.bicep", import.meta.url)).text();
    expect(template).toMatch(/@secure\(\)\n@description\([^\n]*\)\nparam dbToken string = ''/);
    expect(template).toContain("{ name: 'AGENTPLANE_DB_TOKEN', secretRef: 'agentplane-db-token' }");
    expect(template).toContain("? [{ name: 'agentplane-db-token', value: dbToken }]");
    // The volume stays: the registry is on the share.
    expect(template).toContain("volumeMounts: [{ volumeName: 'data', mountPath: '/data' }]");
  });
});
