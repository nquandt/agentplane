import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exampleValue, validateJson, type JsonSchema } from "../src/runs/json-schema.ts";
import { validateJson as webValidateJson } from "../web/src/lib/json-schema.ts";
import { EXAMPLE } from "./helpers.ts";

/** Every schema of the example registry. */
function schemas(): JsonSchema[] {
  const found: JsonSchema[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (entry.name.endsWith(".schema.json")) found.push(JSON.parse(readFileSync(join(dir, entry.name), "utf8")));
    }
  };
  walk(join(EXAMPLE, "agents"));
  return found;
}

describe("the web app's copy of the value check", () => {
  test("gives the same problems as the server's check", () => {
    const list = schemas();
    expect(list.length).toBeGreaterThan(3);
    const values: unknown[] = [null, 1, 2.5, "text", true, [], {}, ["a", 1], { extra: 1 }, { commit: "x", results: [{ ruleId: "", verdict: "maybe" }] }];
    for (const schema of list) {
      for (const value of [exampleValue(schema), ...values]) {
        expect(webValidateJson(schema, value)).toEqual(validateJson(schema, value));
      }
    }
    const bounds: JsonSchema = { type: "object", required: ["n"], properties: { n: { type: "integer", minimum: 1, maximum: 3 }, s: { type: "string", minLength: 2, maxLength: 3 }, l: { type: "array", minItems: 1, maxItems: 1, items: { const: 1 } } } };
    for (const value of [{ n: 0 }, { n: 4, s: "a" }, { n: 2, s: "abcd", l: [] }, { n: 2, l: [2, 1] }]) {
      expect(webValidateJson(bounds, value)).toEqual(validateJson(bounds, value));
    }
  });
});
