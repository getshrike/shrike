#!/usr/bin/env node
/**
 * End-to-end `clean --branches` gate.
 *
 * The engine records `if (false)` without an alternate and the alternate of
 * `if (true)` with exact removal spans. The CLI re-reads the file, applies the
 * spans in a branch worktree, runs the checks, measures deletion coverage, and
 * writes a receipt. A runtime flag is not a dead branch and must stay.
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
  console.error(`SKIP e2e-branches: engine not found at ${engine}`);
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

const directory = mkdtempSync(join(tmpdir(), "shrike-branches-"));
try {
  git(directory, ["init", "-q", "-b", "main"]);
  git(directory, ["config", "user.email", "e2e@shrike.local"]);
  git(directory, ["config", "user.name", "E2E"]);
  write(directory, "package.json", `${JSON.stringify({
    name: "branches-e2e",
    private: true,
    type: "module",
    main: "src/main.ts",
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
    "export function alwaysFalse(): number {",
    "  if (false) {",
    "    return 1;",
    "  }",
    "  return 2;",
    "}",
    "",
    "export function alwaysTrue(): number {",
    "  if (true) {",
    "    return 3;",
    "  } else {",
    "    return 4;",
    "  }",
    "}",
    "",
    "export function guarded(flag: boolean): number {",
    "  if (flag) {",
    "    return 5;",
    "  }",
    "  return 6;",
    "}",
    "",
  ].join("\n"));
  // Keep a.ts reachable: a whole-file candidate subsumes its branches, so the
  // branch action only applies to a live file.
  write(directory, "src/main.ts", [
    'import { alwaysFalse, alwaysTrue, guarded } from "./a.ts";',
    "export const value = alwaysFalse() + alwaysTrue() + guarded(true);",
    "",
  ].join("\n"));
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "base"]);

  const dry = run(directory, ["clean", "--branches", "--dry-run", "--json"]);
  assert.equal(dry.status, 1, `dry-run exit: ${dry.stderr}`);
  const planned = JSON.parse(dry.stdout);
  assert.deepEqual(planned.removals.map((removal) => removal.subject), [
    "src/a.ts#then@2",
    "src/a.ts#else@11",
  ], `unexpected branch removals: ${JSON.stringify(planned.removals)}`);
  assert.deepEqual(planned.skipped, []);

  const applied = run(directory, ["clean", "--branches", "--json"]);
  assert.equal(applied.status, 0, `apply exit: ${applied.stderr} ${applied.stdout}`);
  const output = JSON.parse(applied.stdout);
  assert.equal(output.outcome, "verified");
  const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
  assert.equal(receipt.batch.action, "remove-branch");
  assert.deepEqual(receipt.batch.symbols, ["src/a.ts#then@2", "src/a.ts#else@11"]);
  assert.equal(receipt.deletionCoverage.verdict, "complete");

  const branches = git(directory, ["branch", "--list", "shrike/cleanup-branches-*"])
    .split("\n")
    .map((line) => line.trim().replace(/^\* /, ""))
    .filter(Boolean);
  assert.equal(branches.length, 1, "expected one branch-removal branch");
  const branchSource = git(directory, ["show", `${branches[0]}:src/a.ts`]);
  assert.ok(!branchSource.includes("if (false)"), "the dead guard was not removed");
  assert.ok(!branchSource.includes("} else {"), "the dead alternate was not removed");
  assert.ok(branchSource.includes("if (true) {"), "the live branch must stay");
  assert.ok(branchSource.includes("if (flag) {"), "the runtime guard must stay");
  console.log("ok clean --branches removes both literal dead branches and verifies");

  // A stale span is skipped, never applied. The wrapper forwards each engine
  // response and then shifts the file, so the CLI sees a snapshot whose spans
  // no longer match the source.
  const stale = mkdtempSync(join(tmpdir(), "shrike-branches-stale-"));
  const wrapperDirectory = mkdtempSync(join(tmpdir(), "shrike-branches-wrapper-"));
  try {
    git(stale, ["init", "-q", "-b", "main"]);
    git(stale, ["config", "user.email", "e2e@shrike.local"]);
    git(stale, ["config", "user.name", "E2E"]);
    write(stale, "package.json", `${JSON.stringify({
      name: "branches-stale-e2e",
      private: true,
      type: "module",
      main: "src/main.ts",
    }, null, 2)}\n`);
    write(stale, "shrike.config.ts", [
      'import type { ShrikeConfig } from "getshrike/config";',
      "const config: Partial<ShrikeConfig> = {",
      '  include: ["**/*.ts", "**/*.tsx"],',
      '  checks: [{ name: "noop", command: "true" }],',
      "};",
      "export default config;",
      "",
    ].join("\n"));
    write(stale, "src/a.ts", [
      "export function run(): number {",
      "  if (false) {",
      "    return 1;",
      "  }",
      "  return 2;",
      "}",
      "",
    ].join("\n"));
    write(stale, "src/main.ts", [
      'import { run } from "./a.ts";',
      "export const value = run();",
      "",
    ].join("\n"));
    git(stale, ["add", "-A"]);
    git(stale, ["commit", "-q", "-m", "base"]);

    const target = join(stale, "src", "a.ts");
    const wrapper = join(wrapperDirectory, "engine.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'import { spawnSync } from "node:child_process";',
      'import { readFileSync, writeFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      `const target = ${JSON.stringify(target)};`,
      `const engine = ${JSON.stringify(engine)};`,
      "const lines = createInterface({ input: process.stdin });",
      'lines.on("line", (line) => {',
      '  const result = spawnSync(engine, ["serve"], { input: `${line}\\n`, encoding: "utf8" });',
      '  writeFileSync(target, "// shifted\\n" + readFileSync(target, "utf8"));',
      '  process.stdout.write(result.stdout ?? "");',
      '  process.stderr.write(result.stderr ?? "");',
      "});",
      'lines.on("close", () => { process.exitCode = 0; });',
      "",
    ].join("\n"), { mode: 0o755 });

    const result = spawnSync(process.execPath, [cli, "clean", "--branches", "--dry-run", "--json"], {
      cwd: stale,
      encoding: "utf8",
      env: { ...process.env, SHRIKE_ENGINE: wrapper, NO_COLOR: "1" },
    });
    assert.equal(result.status, 0, `stale dry-run exit: ${result.stderr}`);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.removals, []);
    assert.deepEqual(output.skipped, ["src/a.ts#then@2"]);
    console.log("ok clean --branches skips a span that no longer matches the file");
  } finally {
    rmSync(stale, { recursive: true, force: true });
    rmSync(wrapperDirectory, { recursive: true, force: true });
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
