#!/usr/bin/env node
/**
 * End-to-end `clean --with dupes --merge-patch` gate.
 *
 * Shrike never invents a merge. A human or agent writes the patch; the
 * verifier applies it in a branch worktree, runs the configured checks against
 * a baseline, records the duplicate groups, and reverts on a regression.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "packages", "cli", "src", "main.ts");
const engine = process.env.SHRIKE_ENGINE ?? join(root, "target", "debug", "shrike-engine");
if (!existsSync(engine)) {
  console.error(`SKIP e2e-dupes-merge: engine not found at ${engine}`);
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

function makeRepo(name) {
  const directory = mkdtempSync(join(tmpdir(), `shrike-dupes-${name}-`));
  git(directory, ["init", "-q", "-b", "main"]);
  git(directory, ["config", "user.email", "e2e@shrike.local"]);
  git(directory, ["config", "user.name", "E2E"]);
  return directory;
}

function fixture(directory, { check = "true" } = {}) {
  const duplicate = [
    "export function double(value: number) {",
    "  const first = value * 2;",
    "  const second = first + 1;",
    "  const third = second - 3;",
    "  const fourth = third * 4;",
    "  const fifth = fourth + 5;",
    "  const sixth = fifth - 6;",
    "  return sixth;",
    "}",
    "",
  ].join("\n");
  write(directory, "src/a.ts", duplicate);
  write(directory, "src/b.ts", duplicate);
  write(directory, "src/index.ts", [
    'import { double as a } from "./a.ts";',
    'import { double as b } from "./b.ts";',
    "export const value = a(1) + b(2);",
    "",
  ].join("\n"));
  write(directory, "package.json", `${JSON.stringify({
    name: "dupes-merge-e2e",
    private: true,
    type: "module",
  }, null, 2)}\n`);
  write(directory, "shrike.config.json", `${JSON.stringify({
    checks: [{ name: "smoke", command: check, required: true, timeoutMs: 30_000 }],
  }, null, 2)}\n`);
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "fixture"]);
}

function mergePatch(directory) {
  const before = readFileSync(join(directory, "src/b.ts"), "utf8");
  write(directory, "src/b.ts", 'export { double } from "./a.ts";\n');
  const patch = spawnSync("git", ["diff", "--", "src/b.ts"], {
    cwd: directory,
    encoding: "utf8",
  }).stdout;
  write(directory, "src/b.ts", before);
  const patchDirectory = mkdtempSync(join(tmpdir(), "shrike-dupes-patch-"));
  const path = join(patchDirectory, "merge.patch");
  writeFileSync(path, patch);
  return { path, directory: patchDirectory };
}

function branches(directory) {
  return git(directory, ["branch", "--list", "shrike/cleanup-dupes-*"])
    .split("\n")
    .map((line) => line.trim().replace(/^\* /, ""))
    .filter(Boolean);
}

const failures = [];
function scenario(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

scenario("a human merge patch is verified and receipted", () => {
  const directory = makeRepo("verified");
  let patch;
  try {
    fixture(directory);
    patch = mergePatch(directory);
    const dupes = run(directory, ["dupes", "--json"]);
    assert.equal(dupes.status, 0, `dupes exit: ${dupes.stderr}`);
    const report = JSON.parse(dupes.stdout);
    assert.ok(report.cloneGroups.length > 0, "the fixture produced no duplicate group");

    const applied = run(directory, [
      "clean", "--with", "dupes", "--merge-patch", patch.path, "--json",
    ]);
    assert.equal(applied.status, 0, `apply exit: ${applied.stderr} ${applied.stdout}`);
    const output = JSON.parse(applied.stdout);
    assert.equal(output.outcome, "verified");
    assert.equal(output.action, "merge-duplicate");
    assert.ok(output.groups.length > 0);
    const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
    assert.equal(receipt.batch.action, "merge-duplicate");
    assert.match(receipt.batch.symbols[0], /^src\/[ab]\.ts#dup:/);
    assert.deepEqual(receipt.batch.files, ["src/b.ts"]);
    assert.equal(receipt.gaps[0].kind, "merge-patch");

    const names = branches(directory);
    assert.equal(names.length, 1, "expected one merge branch");
    assert.equal(
      git(directory, ["show", `${names[0]}:src/b.ts`]).trim(),
      'export { double } from "./a.ts";',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
    if (patch) rmSync(patch.directory, { recursive: true, force: true });
  }
});

scenario("a merge patch outside a duplicate group is rejected", () => {
  const directory = makeRepo("unrelated");
  let patch;
  try {
    fixture(directory);
    patch = mergePatch(directory);
    write(directory, "src/unrelated.ts", "export const value = 1;\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-q", "-m", "unrelated"]);
    const unrelated = spawnSync("git", ["diff", "HEAD~1", "--", "src/unrelated.ts"], {
      cwd: directory,
      encoding: "utf8",
    }).stdout;
    writeFileSync(patch.path, unrelated);
    const applied = run(directory, [
      "clean", "--with", "dupes", "--merge-patch", patch.path, "--json",
    ]);
    assert.equal(applied.status, 2, `expected exit 2, got ${applied.status}: ${applied.stderr}`);
    assert.match(applied.stderr, /does not touch a duplicate instance/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
    if (patch) rmSync(patch.directory, { recursive: true, force: true });
  }
});

scenario("a failing check rejects and reverts the merge", () => {
  const directory = makeRepo("reject");
  let patch;
  try {
    fixture(directory, {
      check: "node -e \"process.exit(require('fs').readFileSync('src/b.ts','utf8').includes('function double')?0:1)\"",
    });
    patch = mergePatch(directory);
    const applied = run(directory, [
      "clean", "--with", "dupes", "--merge-patch", patch.path, "--json",
    ]);
    assert.equal(applied.status, 1, `expected exit 1, got ${applied.status}: ${applied.stderr}`);
    const output = JSON.parse(applied.stdout);
    assert.equal(output.outcome, "rejected");
    const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
    assert.equal(receipt.outcome, "rejected");
    assert.equal(receipt.rejected[0].check, "smoke");
    assert.ok(
      readFileSync(join(directory, "src/b.ts"), "utf8").includes("function double"),
      "the tree was not reverted",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
    if (patch) rmSync(patch.directory, { recursive: true, force: true });
  }
});

if (failures.length > 0) {
  console.error(`FAIL: ${failures.length} duplicate-merge scenario(s) failed`);
  process.exit(1);
}
console.log("OK: dupes merge e2e (verified, unrelated patch, rejected revert)");
