// The JSON Schema subset of a run persona's input and output schemas (docs/specs/agent-run-api.md#schemas; Agent
// Plane `docs/runs.md`, "Schemas", which copied this file). Enough to describe structured data, small enough that the
// output setters' parameters work on every harness and model. The caller validates the output again with
// `validateJson` (R-6: the caller always validates; a host may add checks, never instead).

export type JsonSchema = { [key: string]: unknown };

const TYPES = ["object", "array", "string", "number", "integer", "boolean", "null"] as const;

/** Keywords a schema may use. Anything else (`$ref`, `oneOf`, `pattern`, `format`, …) is refused. */
export const SUPPORTED_KEYWORDS = [
  "$schema",
  "title",
  "description",
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
] as const;

const KEYWORDS = new Set<string>(SUPPORTED_KEYWORDS);
const MAX_DEPTH = 16;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonNegativeInt(v: unknown): boolean {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

/** Problems with the schema itself (empty = usable). Paths are JSON-pointer-like (`/properties/files`). */
export function checkSchema(schema: unknown, path = "", depth = 0): string[] {
  const at = path || "/";
  if (!isPlainObject(schema)) return [`${at}: a schema must be an object`];
  if (depth > MAX_DEPTH) return [`${at}: nested deeper than ${MAX_DEPTH}`];
  const problems: string[] = [];
  for (const k of Object.keys(schema)) {
    if (!KEYWORDS.has(k)) problems.push(`${at}: keyword "${k}" is not supported`);
  }
  const type = schema.type;
  const types = Array.isArray(type) ? type : type === undefined ? [] : [type];
  for (const t of types) {
    if (!(TYPES as readonly unknown[]).includes(t)) problems.push(`${at}: unknown type ${JSON.stringify(t)}`);
  }
  if (type === undefined && schema.enum === undefined && schema.const === undefined) {
    problems.push(`${at}: needs "type", "enum" or "const"`);
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    problems.push(`${at}: "enum" must be a non-empty array`);
  }
  for (const k of ["minItems", "maxItems", "minLength", "maxLength"] as const) {
    if (schema[k] !== undefined && !isNonNegativeInt(schema[k])) problems.push(`${at}: "${k}" must be an integer ≥ 0`);
  }
  for (const k of ["minimum", "maximum"] as const) {
    if (schema[k] !== undefined && typeof schema[k] !== "number") problems.push(`${at}: "${k}" must be a number`);
  }
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) problems.push(`${at}: "properties" must be an object`);
    else {
      for (const [name, sub] of Object.entries(schema.properties)) {
        problems.push(...checkSchema(sub, `${path}/properties/${name}`, depth + 1));
      }
    }
  }
  if (schema.required !== undefined) {
    const props = isPlainObject(schema.properties) ? schema.properties : {};
    if (!Array.isArray(schema.required) || !schema.required.every((r) => typeof r === "string")) {
      problems.push(`${at}: "required" must be an array of names`);
    } else {
      for (const r of schema.required) {
        if (!(r in props)) problems.push(`${at}: required "${r}" is not in "properties"`);
      }
    }
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") {
    problems.push(`${at}: "additionalProperties" must be true or false`);
  }
  if (schema.items !== undefined) problems.push(...checkSchema(schema.items, `${path}/items`, depth + 1));
  return problems;
}

/** A top-level output field is part of a tool name (`set_<field>`): a letter, then letters, digits or `_`. */
export const OUTPUT_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;

/** An input schema: the subset, with an object at the root. */
export function checkInputSchema(schema: unknown): string[] {
  const problems = checkSchema(schema);
  if (isPlainObject(schema) && schema.type !== "object") problems.push('/: an input schema has type "object"');
  return problems;
}

/**
 * An output schema: the subset and the portable rules of platform ADR 0013 R-13 (what `agentplane check` enforces):
 * an object at the root, `additionalProperties: false`, at least one property, and property names that fit a tool
 * name. No `$ref` (so no recursion) and no `oneOf`, since the subset has neither.
 */
export function checkOutputSchema(schema: unknown): string[] {
  const problems = checkSchema(schema);
  if (!isPlainObject(schema)) return problems;
  if (schema.type !== "object") problems.push('/: an output schema has type "object"');
  if (schema.additionalProperties !== false) problems.push("/: an output schema has additionalProperties: false");
  const props = isPlainObject(schema.properties) ? Object.keys(schema.properties) : [];
  if (props.length === 0) problems.push("/: an output schema has at least one property");
  for (const name of props) {
    if (!OUTPUT_FIELD.test(name))
      problems.push(`/properties/${name}: not a field name (a letter, then letters, digits or _)`);
  }
  return problems;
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
