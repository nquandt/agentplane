/**
 * Who calls Agent Plane. Each authenticator turns a request into the same `Caller`, so the access checks do not
 * depend on how the caller signed in.
 *
 * - Entra: a person's delegated token for Agent Plane with the scope `AgentPlane.Use`. The groups come from the
 *   `groups` claim. When the person has too many groups, Entra leaves them out of the token ("overage"); the caller
 *   then has `groupsOverage: true`, and a check by group fails closed (open decision AP-2).
 * - Entra, a service (platform ADR 0013, A3): an app-only token for Agent Plane with the app role
 *   `AgentPlane.Invoke`. The caller is `service:<app ID>` (the `azp` or `appid` claim). A service can only list the
 *   agents and use the run API (docs/runs.md); the invoke list of an agent names it in `invoke.services`.
 * - Dev (`AGENTPLANE_DEV_AUTH=1`): no token. The headers `x-agentplane-principal`, `x-agentplane-name`,
 *   `x-agentplane-groups`, `x-agentplane-roles` and `x-agentplane-chain` give the caller. Only for a local computer.
 *   The name can be URI-encoded (a header value is ASCII only).
 *
 * Agent callers (`agent:<id>`) arrive later through Switchboard (phase 2). The dev authenticator can make them now,
 * so that the A2A checks have tests.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export const USER_SCOPE = "AgentPlane.Use";
/** May read private conversations of every agent, for audit. */
export const AUDITOR_ROLE = "AgentPlane.Auditor";
/** The app role of a service that runs agents (platform ADR 0013, A3). Only on an app-only token. */
export const INVOKE_ROLE = "AgentPlane.Invoke";

export interface Caller {
  /** `user:<object ID>`, `agent:<id>` or `service:<app ID>`, in lower case. */
  principal: string;
  /** The display name: the Entra `name` claim, or the dev header `x-agentplane-name`. Null: not known. */
  name: string | null;
  /** The Entra object ID of the person, or null for an agent or a service. */
  userId: string | null;
  /** The app (client) ID of a service, or null for a person or an agent. */
  serviceId?: string | null;
  /** Entra group object IDs, in lower case. */
  groups: string[];
  /** True: Entra left the groups out of the token. A check by group then fails closed. */
  groupsOverage: boolean;
  /** App roles, such as `AgentPlane.Auditor`. */
  roles: string[];
  /** The principals before this caller, the first one first. Empty: the caller started the work. */
  chain: string[];
  via: "entra" | "dev";
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

export type Authenticator = (request: Request) => Promise<Caller>;

const PRINCIPAL = /^(user:[0-9a-f-]{36}|agent:[a-z][a-z0-9-]{0,62}|service:[0-9a-f-]{36})$/;

export function parsePrincipal(value: string): string {
  const principal = value.trim().toLowerCase();
  if (!PRINCIPAL.test(principal)) throw new AuthError(`"${value}" is not a principal: use user:<object ID>, agent:<id> or service:<app ID>`);
  return principal;
}

/** The roles as Entra spells them: the header list is in lower case. */
function knownRole(role: string): string {
  if (role === AUDITOR_ROLE.toLowerCase()) return AUDITOR_ROLE;
  if (role === INVOKE_ROLE.toLowerCase()) return INVOKE_ROLE;
  return role;
}

function list(value: string | null): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

/** A display name from a header or a claim: trimmed, at most 200 characters, null when empty. */
export function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let text = value;
  try {
    text = decodeURIComponent(value);
  } catch {
    // Not URI-encoded: use the value as it is.
  }
  text = text.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);
  return text || null;
}

export function devAuthenticator(): Authenticator {
  return async (request) => {
    const header = request.headers.get("x-agentplane-principal");
    if (!header) throw new AuthError("dev auth: the header x-agentplane-principal is missing");
    const principal = parsePrincipal(header);
    const roles = list(request.headers.get("x-agentplane-roles")).map(knownRole);
    const service = principal.startsWith("service:");
    // As with Entra: a service has the app role, and has no groups and no chain.
    if (service && !roles.includes(INVOKE_ROLE)) throw new AuthError(`dev auth: a service needs the role "${INVOKE_ROLE}" in x-agentplane-roles`);
    return {
      principal,
      name: cleanName(request.headers.get("x-agentplane-name")),
      userId: principal.startsWith("user:") ? principal.slice(5) : null,
      serviceId: service ? principal.slice(8) : null,
      groups: service ? [] : list(request.headers.get("x-agentplane-groups")),
      groupsOverage: false,
      roles,
      chain: service ? [] : list(request.headers.get("x-agentplane-chain")).map(parsePrincipal),
      via: "dev",
    };
  };
}

export interface EntraSettings {
  tenantId: string;
  /** The app ID of Agent Plane's API. */
  clientId: string;
}

export function entraAuthenticator(settings: EntraSettings, keys?: JWTVerifyGetKey): Authenticator {
  const { tenantId, clientId } = settings;
  const jwks = keys ?? createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`));
  return async (request) => {
    const header = request.headers.get("authorization") ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) throw new AuthError("the request has no bearer token");
    let payload;
    try {
      ({ payload } = await jwtVerify(match[1]!, jwks, {
        issuer: [`https://login.microsoftonline.com/${tenantId}/v2.0`, `https://sts.windows.net/${tenantId}/`],
        audience: [clientId, `api://${clientId}`],
      }));
    } catch (error) {
      throw new AuthError(`the Entra token is not valid: ${error instanceof Error ? error.message : error}`);
    }
    if (payload.tid !== tenantId) throw new AuthError("the Entra token is from a different tenant");
    const appRoles = Array.isArray(payload.roles) ? payload.roles.filter((role): role is string => typeof role === "string") : [];
    // An app-only token has no `scp` (and `idtyp: app` when the optional claim is on): a service (A3).
    if (payload.scp === undefined || payload.idtyp === "app") {
      if (!appRoles.includes(INVOKE_ROLE)) throw new AuthError(`the app-only token does not have the app role "${INVOKE_ROLE}"`);
      const appId = typeof payload.azp === "string" ? payload.azp : typeof payload.appid === "string" ? payload.appid : "";
      if (!/^[0-9a-f-]{36}$/i.test(appId)) throw new AuthError("the app-only token has no app ID (azp or appid)");
      return {
        principal: `service:${appId.toLowerCase()}`,
        name: cleanName(payload.app_displayname),
        userId: null,
        serviceId: appId.toLowerCase(),
        groups: [],
        groupsOverage: false,
        roles: appRoles,
        chain: [],
        via: "entra",
      };
    }
    const scopes = typeof payload.scp === "string" ? payload.scp.split(" ") : [];
    if (!scopes.includes(USER_SCOPE)) throw new AuthError(`the Entra token does not have the scope "${USER_SCOPE}"`);
    if (typeof payload.oid !== "string" || !payload.oid) throw new AuthError("the Entra token has no object ID");
    const groups = Array.isArray(payload.groups) ? payload.groups.filter((group): group is string => typeof group === "string").map((group) => group.toLowerCase()) : [];
    // Overage: Entra sends `_claim_names.groups` (or the `hasgroups` claim) in place of the list.
    const claimNames = payload._claim_names as Record<string, unknown> | undefined;
    const groupsOverage = Boolean(claimNames && "groups" in claimNames) || payload.hasgroups === true;
    const roles = Array.isArray(payload.roles) ? payload.roles.filter((role): role is string => typeof role === "string") : [];
    return {
      principal: `user:${payload.oid.toLowerCase()}`,
      name: cleanName(payload.name),
      userId: payload.oid.toLowerCase(),
      groups,
      groupsOverage,
      roles,
      chain: [],
      via: "entra",
    };
  };
}
