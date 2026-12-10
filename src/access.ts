/**
 * The access checks of Agent Plane (platform `docs/agent-plane.md` §4 and §7). Each check returns a decision with a
 * reason code, as Switchboard does, so that a refusal can be explained and audited.
 *
 * - invoke: may this caller talk to this agent?
 * - maintain: may this caller change the agent or use its dev environment?
 * - read: may this caller read this conversation?
 * - write: may this caller send a message to this conversation?
 */
import { AUDITOR_ROLE, type Caller } from "./auth.ts";
import type { Registry } from "./registry/load.ts";
import type { AgentDefinition, Principals } from "./registry/schema.ts";

type Members = Principals & { services?: readonly string[] };

export type Reason =
  | "unknown_agent"
  | "not_in_invoke_list"
  | "groups_overage"
  | "no_edge"
  | "hop_limit"
  | "agent_cannot_read"
  | "not_maintainer"
  | "not_member";

export type Decision = { allow: true } | { allow: false; reason: Reason; message: string };

const ALLOW: Decision = { allow: true };
const deny = (reason: Reason, message: string): Decision => ({ allow: false, reason, message });

/** "yes", "no", or "unknown" when the answer depends on groups that the token left out. */
export function memberOf(principals: Members, caller: Caller): "yes" | "no" | "unknown" {
  // A service is in a list only by its app ID: it has no groups.
  if (caller.serviceId) return principals.services?.includes(caller.serviceId) ? "yes" : "no";
  if (caller.userId && principals.users.includes(caller.userId)) return "yes";
  if (principals.groups.some((group) => caller.groups.includes(group))) return "yes";
  if (caller.groupsOverage && principals.groups.length > 0) return "unknown";
  return "no";
}

function agentOf(principal: string): string | null {
  return principal.startsWith("agent:") ? principal.slice(6) : null;
}

export function canInvoke(registry: Registry, agentId: string, caller: Caller): Decision {
  const agent = registry.agents.get(agentId);
  if (!agent) return deny("unknown_agent", `there is no agent "${agentId}"`);

  const callerAgent = agentOf(caller.principal);
  if (callerAgent) {
    // One hop: an agent that another agent called cannot call a third agent.
    if (caller.chain.some((principal) => agentOf(principal) !== null)) {
      return deny("hop_limit", `"${callerAgent}" was called by another agent, thus it cannot call "${agentId}" (one hop only)`);
    }
    const source = registry.agents.get(callerAgent);
    if (!source || !source.a2a.mayCall.includes(agentId) || !agent.a2a.acceptsFrom.includes(callerAgent)) {
      return deny("no_edge", `the registry has no edge from "${callerAgent}" to "${agentId}": both agents must declare it`);
    }
    return ALLOW;
  }

  switch (memberOf(agent.invoke, caller)) {
    case "yes":
      return ALLOW;
    case "unknown":
      return deny("groups_overage", "your token does not list your groups, thus Agent Plane cannot check the invoke list");
    case "no":
      return deny("not_in_invoke_list", `you are not in the invoke list of "${agentId}"`);
  }
}

function isSponsor(agent: AgentDefinition, caller: Caller): boolean {
  return caller.userId !== null && agent.sponsors.includes(caller.userId);
}

export function canMaintain(registry: Registry, agentId: string, caller: Caller): Decision {
  const agent = registry.agents.get(agentId);
  if (!agent) return deny("unknown_agent", `there is no agent "${agentId}"`);
  if (isSponsor(agent, caller)) return ALLOW;
  switch (memberOf(agent.maintainers, caller)) {
    case "yes":
      return ALLOW;
    case "unknown":
      return deny("groups_overage", "your token does not list your groups, thus Agent Plane cannot check the maintainers");
    case "no":
      return deny("not_maintainer", `you are not a maintainer of "${agentId}"`);
  }
}

export interface ConversationAccess {
  agentId: string;
  /** A chat is private to its members; a thread is open to the invokers of its agent. */
  kind: "chat" | "thread";
  /** The members of a chat. A thread has none. */
  members: readonly string[];
  /** The principals that sent a message to the conversation. */
  actors: readonly string[];
}

/**
 * Chat: the members, the agent's sponsors and the auditors. Thread: the invokers of the agent, the sponsors and the
 * auditors. An agent: only a conversation where it is an actor.
 */
export function canRead(registry: Registry, conversation: ConversationAccess, caller: Caller): Decision {
  const agent = registry.agents.get(conversation.agentId);
  if (!agent) return deny("unknown_agent", `there is no agent "${conversation.agentId}"`);
  // An agent reads only the conversations where it is an actor: the answers to its own calls.
  if (agentOf(caller.principal)) {
    return conversation.actors.includes(caller.principal) ? ALLOW : deny("agent_cannot_read", "an agent can read only the conversations where it is an actor");
  }
  if (isSponsor(agent, caller) || caller.roles.includes(AUDITOR_ROLE)) return ALLOW;
  if (conversation.kind === "chat") {
    return conversation.members.includes(caller.principal) ? ALLOW : deny("not_member", "this chat is private to its members");
  }
  return canInvoke(registry, conversation.agentId, caller);
}

/**
 * May this caller send a message to this conversation? It must be able to read it and to invoke the agent now. In a
 * chat, only the members write: sponsors and auditors can read it, not write.
 */
export function canWrite(registry: Registry, conversation: ConversationAccess, caller: Caller): Decision {
  const read = canRead(registry, conversation, caller);
  if (!read.allow) return read;
  const invoke = canInvoke(registry, conversation.agentId, caller);
  if (!invoke.allow) return invoke;
  if (conversation.kind === "chat" && !conversation.members.includes(caller.principal)) {
    return deny("not_member", "only the members of a chat can write in it");
  }
  return ALLOW;
}
