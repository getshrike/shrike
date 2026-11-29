#!/usr/bin/env node
/**
 * End-to-end `clean --flags` gate.
 *
 * A local literal boolean is the only flag state Shrike can prove without an
 * SDK. When the branch that executes is empty, the whole `if` statement is
 * removed and verified in a branch worktree. A non-empty live branch stays
 * advisory.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "packages", "cli", "src", "main.ts");
const engine = process.env.SHRIKE_ENGINE ?? join(root, "target", "debug", "shrike-engine");
if (!existsSync(engine)) {
  console.error(`SKIP e2e-flags: engine not found at ${engine}`);
  process.exit(0);
}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function write(cwd, path, content) {
  const full = join(cwd, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function run(cwd, args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, SHRIKE_ENGINE: engine, NO_COLOR: "1" },
  });
}

const directory = mkdtempSync(join(tmpdir(), "shrike-flags-"));
try {
  git(directory, ["init", "-q", "-b", "main"]);
  git(directory, ["config", "user.email", "e2e@shrike.local"]);
  git(directory, ["config", "user.name", "E2E"]);
  write(directory, "package.json", `${JSON.stringify({
    name: "flags-e2e",
    private: true,
    type: "module",
  }, null, 2)}\n`);
  write(directory, "shrike.config.ts", [
    'import type { ShrikeConfig } from "getshrike/config";',
    "const config: Partial<ShrikeConfig> = {",
    '  include: ["**/*.ts", "**/*.tsx"],',
    '  checks: [{ name: "noop", command: "true" }],',
    "};",
    "export default config;",
    "",
  ].join("\n"));
  write(directory, "src/a.ts", [
    "const FEATURE = false;",
    "if (FEATURE) {",
    '  console.log("dead");',
    "}",
    "",
    "const LIVE = false;",
    "if (LIVE) {",
    '  console.log("dead");',
    "} else {",
    '  console.log("live");',
    "}",
    "",
    "export const value = 1;",
    "",
  ].join("\n"));
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "base"]);

  const dry = run(directory, ["clean", "--flags", "--dry-run", "--json"]);
  assert.equal(dry.status, 1, `dry-run exit: ${dry.stderr}`);
  const planned = JSON.parse(dry.stdout);
  assert.deepEqual(planned.removals.map((removal) => removal.subject), [
    "src/a.ts#FEATURE",
  ], `unexpected flag removals: ${JSON.stringify(planned.removals)}`);
  assert.deepEqual(planned.skipped, ["src/a.ts#LIVE"]);

  const applied = run(directory, ["clean", "--flags", "--json"]);
  assert.equal(applied.status, 0, `apply exit: ${applied.stderr} ${applied.stdout}`);
  const output = JSON.parse(applied.stdout);
  assert.equal(output.outcome, "verified");
  const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
  assert.equal(receipt.batch.action, "remove-flag-branch");
  assert.deepEqual(receipt.batch.symbols, ["src/a.ts#FEATURE"]);
  assert.equal(receipt.deletionCoverage.verdict, "complete");

  const branches = git(directory, ["branch", "--list", "shrike/cleanup-flags-*"])
    .split("\n")
    .map((line) => line.trim().replace(/^\* /, ""))
    .filter(Boolean);
  assert.equal(branches.length, 1, "expected one flag-removal branch");
  const branchSource = git(directory, ["show", `${branches[0]}:src/a.ts`]);
  assert.ok(!branchSource.includes("if (FEATURE)"), "the dead guard was not removed");
  assert.ok(branchSource.includes("const LIVE = false;"), "the advisory guard must stay");
  assert.ok(branchSource.includes('console.log("live");'), "the live branch must stay");
  console.log("ok clean --flags removes only empty-live literal guards and verifies");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
