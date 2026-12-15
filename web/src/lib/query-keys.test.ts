import { describe, expect, test } from "bun:test";
import { PERSISTED_RESOURCES, cacheBuster, keys, persistKey } from "./query-keys.ts";

describe("the query keys", () => {
  test("each resource has its own first part", () => {
    expect(keys.me()).toEqual(["me"]);
    expect(keys.agents()).toEqual(["agents"]);
    expect(keys.directory()).toEqual(["directory"]);
    expect(keys.chats()).toEqual(["chats"]);
    expect(keys.rooms()).toEqual(["rooms"]);
    expect(keys.run("r1")).toEqual(["run", "r1"]);
  });

  test("the keys of one agent start with its prefix, so one invalidation reaches all of them", () => {
    const prefix = keys.agentAll("lab");
    for (const key of [keys.agent("lab"), keys.access("lab"), keys.runPersona("lab", "review")]) {
      expect(key.slice(0, prefix.length)).toEqual([...prefix]);
    }
    expect(keys.agent("lab")).not.toEqual(keys.access("lab"));
    expect(keys.runPersona("lab", "a")).not.toEqual(keys.runPersona("lab", "b"));
  });

  test("the timeline and the previews of a conversation start with its prefix", () => {
    const prefix = keys.conversationAll("c1");
    expect(keys.timeline("c1").slice(0, 2)).toEqual([...prefix]);
    expect(keys.preview("c1", "2026-12-15T10:00:00.000Z").slice(0, 2)).toEqual([...prefix]);
    // A new activity time is a new preview: the card loads again.
    expect(keys.preview("c1", "a")).not.toEqual(keys.preview("c1", "b"));
  });

  test("the thread lists of all rooms share a prefix", () => {
    expect(keys.threads("team-a").slice(0, 1)).toEqual([...keys.allThreads()]);
    expect(keys.threads("team-a")).not.toEqual(keys.threads("team-b"));
  });

  test("a search of people is trimmed: the same text is the same entry", () => {
    expect(keys.people("  ann ")).toEqual(keys.people("ann"));
    expect(keys.people()).toEqual(["people", ""]);
  });

  test("every resource of the keys may be persisted", () => {
    const firsts = [
      keys.me(), keys.people(), keys.agents(), keys.directory(), keys.agent("a"), keys.run("r"), keys.chats(), keys.rooms(),
      keys.threads("t"), keys.timeline("c"),
    ].map((k) => k[0]);
    for (const first of firsts) expect(PERSISTED_RESOURCES.has(first)).toBe(true);
  });

  test("the stored cache is per person, and a new version or person busts it", () => {
    expect(persistKey("user:1")).not.toBe(persistKey("user:2"));
    expect(cacheBuster("0.13.3", "user:1")).toBe("0.13.3:user:1");
    expect(cacheBuster("0.13.3", "user:1")).not.toBe(cacheBuster("0.13.4", "user:1"));
    expect(cacheBuster("0.13.3", "user:1")).not.toBe(cacheBuster("0.13.3", "user:2"));
  });
});
