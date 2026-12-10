/**
 * Vendor Footing's Agent Run API conformance suite at a pinned commit (footing docs/specs/agent-run-api.md,
 * "In Agent Plane's CI"). nquandt/footing is a separate repository and Agent Plane's CI does not check it out, so the
 * files are copied here and the pin moves only when this script runs again:
 *
 *   bun scripts/vendor-footing.ts <footing checkout> <commit>
 *
 * It copies `packages/agent-run-contract` (its src, which imports only zod, and the suite's registry) and the HTTP
 * client and CLI of `packages/adapters/agent-run-http`, and rewrites the package imports to relative paths.
 * `bun run conformance` runs the CLI; CI runs it against `serve` on the fake Sand (scripts/conformance.ts).
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [repo, commit] = process.argv.slice(2);
if (!repo || !commit) {
  console.error("usage: bun scripts/vendor-footing.ts <footing checkout> <commit>");
  process.exit(2);
}

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", repo!, ...args]);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

const sha = git("rev-parse", `${commit}^{commit}`).trim();
const out = join(import.meta.dir, "..", "vendor", "footing");
rmSync(out, { recursive: true, force: true });

const CONTRACT = "packages/agent-run-contract";
const HTTP = "packages/adapters/agent-run-http";
const files = git("ls-tree", "-r", "--name-only", sha, `${CONTRACT}/src`, `${CONTRACT}/conformance`)
  .split("\n")
  .filter(Boolean);
files.push(`${HTTP}/src/client.ts`, `${HTTP}/src/conformance-cli.ts`);

for (const file of files) {
  let text = git("show", `${sha}:${file}`);
  const target = file.startsWith(CONTRACT) ? join(out, "agent-run-contract", file.slice(CONTRACT.length + 1)) : join(out, "agent-run-http", file.slice(`${HTTP}/src/`.length));
  if (file.startsWith(HTTP)) {
    text = text
      .replaceAll('from "@footing/agent-run-contract/conformance"', 'from "../agent-run-contract/src/conformance.ts"')
      .replaceAll('from "@footing/agent-run-contract"', 'from "../agent-run-contract/src/index.ts"');
  }
  if (/from "@footing\//.test(text)) throw new Error(`${file} imports another Footing package`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}
writeFileSync(join(out, "PIN"), `nquandt/footing ${sha}\n`);
console.log(`vendored ${files.length} files of nquandt/footing ${sha} in vendor/footing`);
