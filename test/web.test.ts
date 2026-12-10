import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApi } from "../src/api.ts";
import { devAuthenticator } from "../src/auth.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { webHandler } from "../src/web.ts";
import { EXAMPLE } from "./helpers.ts";

const { registry } = loadRegistry(EXAMPLE);

function site(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentplane-web-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Agent Plane</title>");
  writeFileSync(join(dir, "assets", "app-abc.js"), "console.log(1)");
  return dir;
}

const apiFor = (dir: string) => createApi({ registry: () => registry, authenticate: devAuthenticator(), config: { auth: "dev", devPeople: [] }, web: webHandler(dir) });

describe("web app", () => {
  test("/ and an app path give index.html with a CSP that allows MSAL", async () => {
    const api = apiFor(site());
    for (const path of ["/", "/chats/cnv_1"]) {
      const response = await api(new Request(`http://local${path}`));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Agent Plane");
      expect(response.headers.get("content-security-policy")).toContain("https://login.microsoftonline.com");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("a file under assets/ is served with a long cache; a missing file is a 404", async () => {
    const api = apiFor(site());
    const asset = await api(new Request("http://local/assets/app-abc.js"));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect((await api(new Request("http://local/assets/missing.js"))).status).toBe(404);
  });

  test("a path out of the folder is not served", async () => {
    const api = apiFor(site());
    const response = await api(new Request("http://local/..%2f..%2fetc%2fpasswd"));
    expect(await response.text()).not.toContain("root:");
  });

  test("the API paths stay API paths", async () => {
    const api = apiFor(site());
    expect(await (await api(new Request("http://local/config.json"))).json()).toEqual({ auth: "dev", devPeople: [] });
    expect((await api(new Request("http://local/v1/nothing"))).status).toBe(401);
    expect(await (await api(new Request("http://local/healthz"))).json()).toEqual({ ok: true });
  });

  test("no build: / says that the web app is not built", async () => {
    const api = apiFor(join(tmpdir(), `agentplane-none-${crypto.randomUUID()}`));
    const response = await api(new Request("http://local/"));
    expect(await response.text()).toContain("not built");
  });
});
