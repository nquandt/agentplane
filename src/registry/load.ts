/**
 * Read a registry folder and check it (schema.ts for each file, then the checks across files).
 * A registry with an error is refused as a whole: Agent Plane never serves half of a registry.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { z } from "zod";
import { AgentDefinition, PoolsFile, type Pool } from "./schema.ts";
import { checkRegistry } from "./check.ts";
import { buildInstructions, instructionsKey, MAX_INSTRUCTIONS_BYTES, threadInstructions, utf8Bytes } from "./instructions.ts";
import { checkSchema, type JsonSchema } from "../runs/json-schema.ts";
import { buildRunInstructions, type OutputMode } from "../runs/instructions.ts";
import { checkOutputSubset } from "../runs/tools.ts";

export interface Problem {
  severity: "error" | "warning";
  /** The file, relative to the registry folder. */
  file: string;
  /** Where in the file, for example "a2a.mayCall[0]". Empty: the whole file. */
  path: string;
  message: string;
}

export interface Registry {
  root: string;
  agents: ReadonlyMap<string, AgentDefinition>;
  pools: ReadonlyMap<string, Pool>;
  /** The file of each agent, relative to the root. */
  files: ReadonlyMap<string, string>;
  /** The session instructions of each agent and persona (`instructionsKey`), read at load (instructions.ts). */
  instructions: ReadonlyMap<string, string>;
  /** The run personas of each agent (`instructionsKey`), with their schemas and instructions read at load. */
  runs: ReadonlyMap<string, LoadedRunPersona>;
}

export interface LoadedRunPersona {
  input: JsonSchema;
  output: JsonSchema;
  /** The session instructions of a run (src/runs/instructions.ts), for each output mode. */
  instructions: Record<OutputMode, string>;
}

/** The largest schema file. */
export const MAX_SCHEMA_BYTES = 64 * 1024;

export interface LoadResult {
  registry: Registry;
  problems: Problem[];
}

/** Parse YAML or JSON by the file extension. */
export function parseFile(path: string): unknown {
  const text = readFileSync(path, "utf8");
  return path.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text);
}

function issues(file: string, error: z.ZodError): Problem[] {
  return error.issues.map((issue) => ({
    severity: "error" as const,
    file,
    path: issue.path.map((part, index) => (typeof part === "number" ? `[${part}]` : index === 0 ? String(part) : `.${String(part)}`)).join(""),
    message: issue.message,
  }));
}

const DEFINITION_FILE = /\.(ya?ml|json)$/;

export function loadRegistry(root: string): LoadResult {
  const problems: Problem[] = [];
  const agents = new Map<string, AgentDefinition>();
  const files = new Map<string, string>();
  const pools = new Map<string, Pool>();

  const poolsPath = ["pools.yaml", "pools.yml", "pools.json"].map((name) => join(root, name)).find((path) => existsSync(path));
  if (!poolsPath) {
    problems.push({ severity: "error", file: "pools.yaml", path: "", message: "the registry has no pools file" });
  } else {
    const file = relative(root, poolsPath);
    try {
      const parsed = PoolsFile.safeParse(parseFile(poolsPath));
      if (!parsed.success) problems.push(...issues(file, parsed.error));
      else {
        for (const [index, pool] of parsed.data.pools.entries()) {
          if (pools.has(pool.id)) problems.push({ severity: "error", file, path: `pools[${index}].id`, message: `the pool "${pool.id}" is there two times` });
          pools.set(pool.id, pool);
        }
      }
    } catch (error) {
      problems.push({ severity: "error", file, path: "", message: `cannot read the file: ${error instanceof Error ? error.message : error}` });
    }
  }

  const agentsDir = join(root, "agents");
  const names = existsSync(agentsDir) ? readdirSync(agentsDir).filter((name) => DEFINITION_FILE.test(name) && statSync(join(agentsDir, name)).isFile()).sort() : [];
  if (names.length === 0) problems.push({ severity: "warning", file: "agents/", path: "", message: "the registry has no agents" });
  for (const name of names) {
    const file = `agents/${name}`;
    let data: unknown;
    try {
      data = parseFile(join(agentsDir, name));
    } catch (error) {
      problems.push({ severity: "error", file, path: "", message: `cannot read the file: ${error instanceof Error ? error.message : error}` });
      continue;
    }
    const parsed = AgentDefinition.safeParse(data);
    if (!parsed.success) {
      problems.push(...issues(file, parsed.error));
      continue;
    }
    const agent = parsed.data;
    const expected = name.replace(DEFINITION_FILE, "");
    if (agent.id !== expected) {
      problems.push({ severity: "error", file, path: "id", message: `the ID "${agent.id}" must be the file name ("${expected}")` });
      continue;
    }
    agents.set(agent.id, agent);
    files.set(agent.id, file);
  }

  const instructions = new Map<string, string>();
  const runs = new Map<string, LoadedRunPersona>();
  const registry: Registry = { root, agents, pools, files, instructions, runs };
  problems.push(...checkRegistry(registry));
  if (!hasErrors(problems)) problems.push(...readInstructions(registry, instructions));
  if (!hasErrors(problems)) problems.push(...readRunPersonas(registry, runs));
  return { registry, problems };
}

/** Read the persona files and build the instructions of each persona. Run after the checks (the paths are good). */
function readInstructions(registry: Registry, out: Map<string, string>): Problem[] {
  const problems: Problem[] = [];
  for (const agent of registry.agents.values()) {
    const file = registry.files.get(agent.id)!;
    // An agent with no persona still gets the header.
    const personas = agent.personas.length ? agent.personas : [undefined];
    for (const [index, persona] of personas.entries()) {
      const path = persona ? `personas[${index}].instructions` : "description";
      let text: string | undefined;
      if (persona?.instructions) {
        try {
          text = readFileSync(join(registry.root, "agents", agent.id, persona.instructions), "utf8");
        } catch (error) {
          problems.push({ severity: "error", file, path, message: `cannot read the file: ${error instanceof Error ? error.message : error}` });
          continue;
        }
      }
      const instructions = buildInstructions(agent, persona, text);
      // A thread's session gets more (THREAD_NOTE): the limit is for that one.
      const bytes = utf8Bytes(threadInstructions(instructions));
      if (bytes > MAX_INSTRUCTIONS_BYTES) {
        const what = persona ? `the persona "${persona.id}"` : `the agent "${agent.id}"`;
        problems.push({ severity: "error", file, path, message: `the instructions of ${what} are ${bytes} bytes with the header and the thread note; Sand takes at most ${MAX_INSTRUCTIONS_BYTES} (32 KiB)` });
        continue;
      }
      out.set(instructionsKey(agent.id, persona?.id), instructions);
    }
  }
  return problems;
}

/** Read the schemas, preambles and skills of the run personas, and check them. Run after the checks. */
function readRunPersonas(registry: Registry, out: Map<string, LoadedRunPersona>): Problem[] {
  const problems: Problem[] = [];
  for (const agent of registry.agents.values()) {
    const file = registry.files.get(agent.id)!;
    const read = (path: string) => readFileSync(join(registry.root, "agents", agent.id, path), "utf8");
    for (const [index, persona] of agent.runPersonas.entries()) {
      const at = `runPersonas[${index}]`;
      const error = (path: string, message: string) => problems.push({ severity: "error", file, path: `${at}.${path}`, message });
      const schemas: Partial<Record<"input" | "output", JsonSchema>> = {};
      for (const kind of ["input", "output"] as const) {
        let text: string;
        try {
          text = read(persona[kind]);
        } catch (cause) {
          error(kind, `cannot read the file: ${cause instanceof Error ? cause.message : cause}`);
          continue;
        }
        if (utf8Bytes(text) > MAX_SCHEMA_BYTES) {
          error(kind, `the schema is larger than ${MAX_SCHEMA_BYTES} bytes`);
          continue;
        }
        let schema: unknown;
        try {
          schema = JSON.parse(text);
        } catch (cause) {
          error(kind, `the schema is not JSON: ${cause instanceof Error ? cause.message : cause}`);
          continue;
        }
        const found = checkSchema(schema);
        const value = schema as JsonSchema;
        if (found.length === 0 && kind === "input" && value.type !== "object") found.push(`/: the input schema must have "type": "object"`);
        // The portable subset of an output schema (R-13): each top-level property is an output tool.
        if (found.length === 0 && kind === "output") found.push(...checkOutputSubset(value));
        for (const problem of found) error(kind, problem);
        if (found.length === 0) schemas[kind] = value;
      }
      let preamble: string | undefined;
      const skills: { path: string; text: string }[] = [];
      try {
        if (persona.instructions) preamble = read(persona.instructions);
        for (const path of persona.skills) skills.push({ path, text: read(path) });
      } catch (cause) {
        error("instructions", `cannot read the file: ${cause instanceof Error ? cause.message : cause}`);
        continue;
      }
      if (!schemas.input || !schemas.output) continue;
      // The repositories of a person's run (R-7): each named input field is a string property of the input.
      const properties = (schemas.input.properties ?? {}) as Record<string, { type?: unknown }>;
      persona.repositories?.input.forEach((field, n) => {
        if (properties[field]?.type !== "string") error(`repositories.input[${n}]`, `"${field}" is not a string property of the input schema`);
      });
      const instructions = {
        tools: buildRunInstructions(agent, persona, preamble, skills, schemas.output, "tools"),
        message: buildRunInstructions(agent, persona, preamble, skills, schemas.output, "message"),
      };
      const bytes = Math.max(utf8Bytes(instructions.tools), utf8Bytes(instructions.message));
      if (bytes > MAX_INSTRUCTIONS_BYTES) {
        error("instructions", `the run instructions of "${persona.id}" are ${bytes} bytes with the header, the skills and the output part; Sand takes at most ${MAX_INSTRUCTIONS_BYTES} (32 KiB)`);
        continue;
      }
      out.set(instructionsKey(agent.id, persona.id), { input: schemas.input, output: schemas.output, instructions });
    }
  }
  return problems;
}

export function hasErrors(problems: readonly Problem[]): boolean {
  return problems.some((problem) => problem.severity === "error");
}

export function formatProblem(problem: Problem): string {
  const where = problem.path ? `${problem.file} ${problem.path}` : problem.file;
  return `${problem.severity}: ${where}: ${problem.message}`;
}
