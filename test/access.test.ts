import { describe, expect, test } from "bun:test";
import { canInvoke, canMaintain, canRead, canWrite } from "../src/access.ts";
import { AUDITOR_ROLE } from "../src/auth.ts";
import { loadRegistry } from "../src/registry/load.ts";
import { agent, ENGINEERS, EXAMPLE, PERSON, person, LAB_MAINTAINERS, LAB_SPONSOR, LAB_TEAM } from "./helpers.ts";

const { registry } = loadRegistry(EXAMPLE);
const reason = (decision: { allow: boolean; reason?: string }) => (decision.allow ? "allow" : decision.reason);

describe("invoke", () => {
  test("a member of the invoke group may invoke", () => {
    expect(reason(canInvoke(registry, "lab", person([LAB_TEAM])))).toBe("allow");
  });
  test("a person outside the invoke group may not", () => {
    expect(reason(canInvoke(registry, "lab", person([ENGINEERS])))).toBe("not_in_invoke_list");
  });
  test("group overage fails closed", () => {
    expect(reason(canInvoke(registry, "lab", person([], { groupsOverage: true })))).toBe("groups_overage");
  });
  test("an unknown agent", () => {
    expect(reason(canInvoke(registry, "nobody", person([LAB_TEAM])))).toBe("unknown_agent");
  });
});

describe("agent to agent", () => {
  test("a declared edge allows the call", () => {
    expect(reason(canInvoke(registry, "lab", agent("payments")))).toBe("allow");
    expect(reason(canInvoke(registry, "platform", agent("lab")))).toBe("allow");
  });
  test("no edge, no call", () => {
    expect(reason(canInvoke(registry, "payments", agent("lab")))).toBe("no_edge");
    expect(reason(canInvoke(registry, "platform", agent("payments")))).toBe("no_edge");
  });
  test("one hop only", () => {
    const chain = [`user:${PERSON}`, "agent:payments"];
    expect(reason(canInvoke(registry, "platform", agent("lab", chain)))).toBe("hop_limit");
  });
});

describe("maintain", () => {
  test("sponsors and maintainers may maintain", () => {
    expect(reason(canMaintain(registry, "lab", person([LAB_MAINTAINERS])))).toBe("allow");
    expect(reason(canMaintain(registry, "lab", { ...person(), principal: `user:${LAB_SPONSOR}`, userId: LAB_SPONSOR }))).toBe("allow");
  });
  test("an invoker is not a maintainer", () => {
    expect(reason(canMaintain(registry, "lab", person([LAB_TEAM])))).toBe("not_maintainer");
  });
});

describe("read and write a conversation", () => {
  const OTHER = "user:22222222-2222-2222-2222-222222222222";
  const thread = { agentId: "lab", kind: "thread" as const, members: [], actors: [OTHER] };
  const chat = { agentId: "lab", kind: "chat" as const, members: [OTHER], actors: [OTHER] };
  const sponsor = { ...person(), principal: `user:${LAB_SPONSOR}`, userId: LAB_SPONSOR };

  test("a thread is readable and writable by the invokers of its agent", () => {
    expect(reason(canRead(registry, thread, person([LAB_TEAM])))).toBe("allow");
    expect(reason(canWrite(registry, thread, person([LAB_TEAM])))).toBe("allow");
    expect(reason(canRead(registry, thread, person([ENGINEERS])))).toBe("not_in_invoke_list");
  });
  test("a thread actor that left the invoke group cannot read it", () => {
    expect(reason(canRead(registry, { ...thread, actors: [`user:${PERSON}`] }, person([ENGINEERS])))).toBe("not_in_invoke_list");
  });
  test("a chat is readable by its members, sponsors and auditors only", () => {
    expect(reason(canRead(registry, chat, person([LAB_TEAM])))).toBe("not_member");
    expect(reason(canRead(registry, { ...chat, members: [`user:${PERSON}`] }, person()))).toBe("allow");
    expect(reason(canRead(registry, chat, person([], { roles: [AUDITOR_ROLE] })))).toBe("allow");
    expect(reason(canRead(registry, chat, sponsor))).toBe("allow");
  });
  test("a former actor of a chat that is not a member cannot read it", () => {
    expect(reason(canRead(registry, { ...chat, actors: [OTHER, `user:${PERSON}`] }, person([LAB_TEAM])))).toBe("not_member");
  });
  test("in a chat only members write, and they must still be able to invoke", () => {
    expect(reason(canWrite(registry, { ...chat, members: [`user:${PERSON}`] }, person([LAB_TEAM])))).toBe("allow");
    expect(reason(canWrite(registry, { ...chat, members: [`user:${PERSON}`] }, person([ENGINEERS])))).toBe("not_in_invoke_list");
    expect(reason(canWrite(registry, chat, { ...sponsor, groups: [LAB_TEAM] }))).toBe("not_member");
    expect(reason(canWrite(registry, chat, person([LAB_TEAM], { roles: [AUDITOR_ROLE] })))).toBe("not_member");
  });
  test("an agent reads only a conversation where it is an actor", () => {
    expect(reason(canRead(registry, thread, agent("payments")))).toBe("agent_cannot_read");
    expect(reason(canRead(registry, { ...chat, actors: ["agent:payments"] }, agent("payments")))).toBe("allow");
  });
});
