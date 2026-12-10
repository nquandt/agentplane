import { describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { AuthError, devAuthenticator, entraAuthenticator, INVOKE_ROLE, parsePrincipal } from "../src/auth.ts";

const TENANT = "33333333-3333-3333-3333-333333333333";
const CLIENT = "44444444-4444-4444-4444-444444444444";
const OID = "55555555-5555-5555-5555-555555555555";

const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
const authenticate = entraAuthenticator({ tenantId: TENANT, clientId: CLIENT }, createLocalJWKSet({ keys: [jwk] }));

async function token(claims: Record<string, unknown>, tenant = TENANT) {
  const base: Record<string, unknown> = { tid: tenant, oid: OID, scp: "AgentPlane.Use" };
  for (const [key, value] of Object.entries(claims)) {
    if (value === undefined) delete base[key];
    else base[key] = value;
  }
  return new SignJWT(base)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`)
    .setAudience(CLIENT)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

const request = (value: string) => new Request("http://local/", { headers: { authorization: `Bearer ${value}` } });

describe("entra", () => {
  test("a person with groups", async () => {
    const caller = await authenticate(request(await token({ groups: ["AAAAAAAA-0000-0000-0000-000000000000"] })));
    expect(caller.principal).toBe(`user:${OID}`);
    expect(caller.groups).toEqual(["aaaaaaaa-0000-0000-0000-000000000000"]);
    expect(caller.groupsOverage).toBe(false);
  });
  test("group overage is marked", async () => {
    const caller = await authenticate(request(await token({ _claim_names: { groups: "src1" } })));
    expect(caller.groupsOverage).toBe(true);
  });
  test("the scope is required", async () => {
    await expect(authenticate(request(await token({ scp: "Other" })))).rejects.toThrow(AuthError);
  });
  test("another tenant is refused", async () => {
    await expect(authenticate(request(await token({}, "66666666-6666-6666-6666-666666666666")))).rejects.toThrow(AuthError);
  });
  test("an app-only token with AgentPlane.Invoke is a service (A3)", async () => {
    const caller = await authenticate(request(await token({ scp: undefined, idtyp: "app", azp: "AAAAAAAA-1111-1111-1111-111111111111", roles: [INVOKE_ROLE] })));
    expect(caller.principal).toBe("service:aaaaaaaa-1111-1111-1111-111111111111");
    expect(caller.serviceId).toBe("aaaaaaaa-1111-1111-1111-111111111111");
    expect(caller.userId).toBeNull();
    expect(caller.groups).toEqual([]);
  });
  test("an app-only token without the role is refused", async () => {
    await expect(authenticate(request(await token({ scp: undefined, azp: "aaaaaaaa-1111-1111-1111-111111111111", roles: [] })))).rejects.toThrow(INVOKE_ROLE);
  });
  test("a v1 app-only token gives the app ID in appid", async () => {
    const caller = await authenticate(request(await token({ scp: undefined, appid: "aaaaaaaa-2222-2222-2222-222222222222", roles: [INVOKE_ROLE] })));
    expect(caller.principal).toBe("service:aaaaaaaa-2222-2222-2222-222222222222");
  });
  test("no token is refused", async () => {
    await expect(authenticate(new Request("http://local/"))).rejects.toThrow("no bearer token");
  });
});

describe("dev", () => {
  test("reads the headers", async () => {
    const caller = await devAuthenticator()(new Request("http://local/", {
      headers: { "x-agentplane-principal": "agent:Lab", "x-agentplane-chain": `user:${OID}` },
    }));
    expect(caller.principal).toBe("agent:lab");
    expect(caller.userId).toBeNull();
    expect(caller.chain).toEqual([`user:${OID}`]);
  });
  test("a service needs the invoke role", async () => {
    const headers = { "x-agentplane-principal": "service:aaaaaaaa-1111-1111-1111-111111111111", "x-agentplane-groups": "g1" };
    await expect(devAuthenticator()(new Request("http://local/", { headers }))).rejects.toThrow(INVOKE_ROLE);
    const caller = await devAuthenticator()(new Request("http://local/", { headers: { ...headers, "x-agentplane-roles": "AgentPlane.Invoke" } }));
    expect(caller.serviceId).toBe("aaaaaaaa-1111-1111-1111-111111111111");
    expect(caller.roles).toEqual([INVOKE_ROLE]);
    expect(caller.groups).toEqual([]);
  });
  test("refuses a bad principal", () => {
    expect(() => parsePrincipal("service:orchestra")).toThrow(AuthError);
  });
});
