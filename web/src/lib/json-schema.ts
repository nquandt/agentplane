// A copy of the value check of the server's JSON Schema subset (src/runs/json-schema.ts, `validateJson`; that file is a
// copy of Footing's contract package). The web app checks a run's output with it, and the server's own check stays the
// authority. test/web-json-schema.test.ts (in the repository root) checks that the two give the same problems.

export type JsonSchema = { [key: string]: unknown };

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function matchesType(t: string, v: unknown): boolean {
  const actual = typeOf(v);
  return actual === t || (t === "number" && actual === "integer");
}

/**
 * Problems of `value` against a schema of the subset (empty = valid). Run `checkSchema` first: keywords
 * outside the subset are ignored here.
 */
export function validateJson(schema: JsonSchema, value: unknown, path = ""): string[] {
  const at = path || "/";
  const problems: string[] = [];
  const type = schema.type;
  if (type !== undefined) {
    const types = (Array.isArray(type) ? type : [type]) as string[];
    if (!types.some((t) => matchesType(t, value))) {
      return [`${at}: expected ${types.join(" or ")}, got ${typeOf(value)}`];
    }
  }
  if (schema.const !== undefined && JSON.stringify(schema.const) !== JSON.stringify(value)) {
    problems.push(`${at}: must be ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    problems.push(`${at}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}`);
  }
  if (typeof value === "string") {
    const len = [...value].length;
    if (typeof schema.maxLength === "number" && len > schema.maxLength)
      problems.push(`${at}: longer than ${schema.maxLength} characters`);
    if (typeof schema.minLength === "number" && len < schema.minLength)
      problems.push(`${at}: shorter than ${schema.minLength} characters`);
  }
  if (typeof value === "number") {
    if (typeof schema.maximum === "number" && value > schema.maximum)
      problems.push(`${at}: greater than ${schema.maximum}`);
    if (typeof schema.minimum === "number" && value < schema.minimum)
      problems.push(`${at}: less than ${schema.minimum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems)
      problems.push(`${at}: more than ${schema.maxItems} items`);
    if (typeof schema.minItems === "number" && value.length < schema.minItems)
      problems.push(`${at}: fewer than ${schema.minItems} items`);
    if (isPlainObject(schema.items)) {
      value.forEach((item, i) => {
        problems.push(...validateJson(schema.items as JsonSchema, item, `${path}/${i}`));
      });
    }
  }
  if (isPlainObject(value)) {
    const props = isPlainObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const r of schema.required as string[]) {
        if (!(r in value)) problems.push(`${at}: missing "${r}"`);
      }
    }
    for (const [k, v] of Object.entries(value)) {
      const sub = props[k];
      if (isPlainObject(sub)) problems.push(...validateJson(sub, v, `${path}/${k}`));
      else if (schema.additionalProperties === false) problems.push(`${at}: unexpected property "${k}"`);
    }
  }
  return problems;
}
