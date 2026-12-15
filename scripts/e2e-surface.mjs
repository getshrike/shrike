#!/usr/bin/env node
/**
 * End-to-end `clean --with env|i18n|config-keys|assets|surface` gate.
 *
 * The surface analysis is opt-in and fails closed on a dynamic access. A
 * verified action removes whole declaration lines or assets in a branch
 * worktree, runs the configured checks, records deletion coverage, and
 * reverts on a regression.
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
  console.error(`SKIP e2e-surface: engine not found at ${engine}`);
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
  const directory = mkdtempSync(join(tmpdir(), `shrike-surface-${name}-`));
  git(directory, ["init", "-q", "-b", "main"]);
  git(directory, ["config", "user.email", "e2e@shrike.local"]);
  git(directory, ["config", "user.name", "E2E"]);
  return directory;
}

function fixture(directory, { dynamic = false, check = "true" } = {}) {
  write(directory, "package.json", `${JSON.stringify({
    name: "surface-e2e",
    private: true,
    type: "module",
  }, null, 2)}\n`);
  write(directory, "shrike.config.json", `${JSON.stringify({
    checks: [{ name: "smoke", command: check, required: true, timeoutMs: 30_000 }],
  }, null, 2)}\n`);
  write(directory, ".env", "USED=1\nUNUSED=2\n");
  write(directory, "config/app.json", '{\n  "used": true,\n  "unused": false\n}\n');
  write(directory, "config/app.schema.json", `${JSON.stringify({
    type: "object",
    properties: { used: { type: "boolean" }, unused: { type: "boolean" } },
  }, null, 2)}\n`);
  write(directory, "locales/en.json", '{\n  "greeting": "Hello",\n  "unused": "Unused"\n}\n');
  write(directory, "public/used.svg", "<svg>used</svg>\n");
  write(directory, "public/unused.svg", "<svg>unused</svg>\n");
  write(directory, "src/i18n.ts", "export function t(key: string): string {\n  return key;\n}\n");
  write(directory, "src/app.ts", [
    'import config from "../config/app.json";',
    'import { t } from "./i18n.ts";',
    "",
    "export function main() {",
    "  const used = process.env.USED;",
    dynamic ? "  const dynamic = process.env[used ? \"USED\" : \"UNUSED\"];" : "  const dynamic = \"static\";",
    '  const logo = "/used.svg";',
    '  return `${t("greeting")} ${used} ${dynamic} ${logo} ${config.used}`;',
    "}",
    "",
  ].join("\n"));
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "fixture"]);
}

function assetFixture(directory, { dynamic = false } = {}) {
  write(directory, "package.json", `${JSON.stringify({
    name: "surface-assets-e2e",
    private: true,
    type: "module",
    main: "src/app.tsx",
  }, null, 2)}\n`);
  write(directory, "shrike.config.json", `${JSON.stringify({
    checks: [{ name: "smoke", command: "true", required: true, timeoutMs: 30_000 }],
  }, null, 2)}\n`);
  for (const asset of [
    "used.png", "nested/nested.png", "css.png", "dead.png", "unused.png", "comment.png",
  ]) {
    write(directory, `public/${asset}`, `asset ${asset}\n`);
  }
  write(directory, "src/app.tsx", [
    'import "./styles.css";',
    "",
    "// /comment.png is only prose and must not protect the asset.",
    "export function main() {",
    "  const nested = `/nested/nested.png?w=1`;",
    dynamic
      ? '  const assetName = "nested";\n  const dynamic = new URL(assetName, import.meta.url);'
      : '  const dynamic = "static";',
    '  return <img src="/used.png#top" alt={`${nested}${dynamic}`} />;',
    "}",
    "",
  ].join("\n"));
  write(directory, "src/styles.css", '.hero {\n  background: url("/css.png");\n}\n');
  write(directory, "src/dead.ts", 'export function deadView(): string {\n  return "/dead.png";\n}\n');
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "asset fixture"]);
}

function branches(directory, pattern) {
  return git(directory, ["branch", "--list", pattern])
    .split("\n")
    .map((line) => line.trim().replace(/^\* /, ""))
    .filter(Boolean);
}

function branchHasFile(directory, branch, path) {
  return spawnSync("git", ["cat-file", "-e", `${branch}:${path}`], {
    cwd: directory,
    encoding: "utf8",
  }).status === 0;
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

scenario("env removal is verified and receipted", () => {
  const directory = makeRepo("env");
  try {
    fixture(directory);
    const dry = run(directory, ["clean", "--with", "env", "--dry-run", "--json"]);
    assert.equal(dry.status, 1, `dry-run exit: ${dry.stderr}`);
    const planned = JSON.parse(dry.stdout);
    assert.deepEqual(planned.removals.map((removal) => removal.subject), [".env#UNUSED"]);

    const applied = run(directory, ["clean", "--with", "env", "--json"]);
    assert.equal(applied.status, 0, `apply exit: ${applied.stderr} ${applied.stdout}`);
    const output = JSON.parse(applied.stdout);
    assert.equal(output.outcome, "verified");
    const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
    assert.equal(receipt.batch.action, "remove-env-var");
    assert.deepEqual(receipt.batch.symbols, [".env#UNUSED"]);
    assert.equal(receipt.deletionCoverage.verdict, "complete");
    assert.equal(receipt.deletionCoverage.removedLines, 1);
    assert.equal(receipt.gaps[0].kind, "external-consumer");

    const names = branches(directory, "shrike/cleanup-surface-*");
    assert.equal(names.length, 1, "expected one surface branch");
    const source = git(directory, ["show", `${names[0]}:.env`]);
    assert.ok(source.includes("USED=1"), "the live env var was removed");
    assert.ok(!source.includes("UNUSED"), "the unused env var survived");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

scenario("one surface pass removes every family", () => {
  const directory = makeRepo("all");
  try {
    fixture(directory);
    const applied = run(directory, ["clean", "--with", "surface", "--json"]);
    assert.equal(applied.status, 0, `apply exit: ${applied.stderr} ${applied.stdout}`);
    const output = JSON.parse(applied.stdout);
    assert.equal(output.outcome, "verified");
    assert.equal(output.action, "remove-surface");
    assert.deepEqual(output.removals.map((removal) => removal.subject).sort(), [
      ".env#UNUSED",
      "config/app.json#unused",
      "locales/en.json#unused",
      "public/unused.svg",
    ]);
    const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
    assert.equal(receipt.batch.action, "remove-surface");
    assert.equal(receipt.deletionCoverage.verdict, "complete");
    assert.equal(receipt.deletionCoverage.removedLines, 6);

    const names = branches(directory, "shrike/cleanup-surface-*");
    assert.equal(names.length, 1, "expected one surface branch");
    const env = git(directory, ["show", `${names[0]}:.env`]);
    const config = JSON.parse(git(directory, ["show", `${names[0]}:config/app.json`]));
    const locale = JSON.parse(git(directory, ["show", `${names[0]}:locales/en.json`]));
    assert.deepEqual(config, { used: true });
    assert.deepEqual(locale, { greeting: "Hello" });
    assert.ok(env.includes("USED=1") && !env.includes("UNUSED"));
    const asset = spawnSync("git", ["cat-file", "-e", `${names[0]}:public/unused.svg`], {
      cwd: directory,
      encoding: "utf8",
    });
    assert.notEqual(asset.status, 0, "the unused asset survived");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

scenario("a dynamic access fails closed", () => {
  const directory = makeRepo("dynamic");
  try {
    fixture(directory, { dynamic: true });
    const applied = run(directory, ["clean", "--with", "env", "--json"]);
    assert.equal(applied.status, 4, `expected exit 4, got ${applied.status}: ${applied.stderr}`);
    assert.match(applied.stderr, /incomplete/);
    assert.equal(branches(directory, "shrike/cleanup-surface-*").length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

scenario("a regression rejects and reverts the removal", () => {
  const directory = makeRepo("reject");
  try {
    fixture(directory, {
      check: "node -e \"process.exit(require('fs').readFileSync('.env','utf8').includes('UNUSED')?0:1)\"",
    });
    const applied = run(directory, ["clean", "--with", "env", "--json"]);
    assert.equal(applied.status, 1, `expected exit 1, got ${applied.status}: ${applied.stderr}`);
    const output = JSON.parse(applied.stdout);
    assert.equal(output.outcome, "rejected");
    const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
    assert.equal(receipt.outcome, "rejected");
    assert.equal(receipt.rejected[0].check, "smoke");
    assert.ok(readFileSync(join(directory, ".env"), "utf8").includes("UNUSED"), "the tree was not reverted");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

scenario("graph-aware assets protect live references and skip dead-only assets", () => {
  const directory = makeRepo("assets");
  try {
    assetFixture(directory);
    const report = run(directory, ["report", "--with", "assets", "--json"]);
    assert.ok(report.status === 0 || report.status === 1, `asset report exit: ${report.stderr}`);
    const parsed = JSON.parse(report.stdout);
    const assets = parsed.candidates
      .filter((candidate) => candidate.kind === "unused-asset")
      .map((candidate) => candidate.subject)
      .sort();
    assert.deepEqual(assets, [
      "public/comment.png",
      "public/dead.png",
      "public/unused.png",
    ], `unexpected asset candidates: ${JSON.stringify(assets)}`);
    const dead = parsed.candidates.find((candidate) => candidate.subject === "public/dead.png");
    assert.ok(
      dead.evidence.some((item) => item.detail.includes("referenced only by dead code (src/dead.ts)")),
      `dead-only evidence missing: ${JSON.stringify(dead.evidence)}`,
    );
    for (const live of ["public/used.png", "public/nested/nested.png", "public/css.png"]) {
      assert.ok(
        !parsed.candidates.some((candidate) => candidate.subject === live),
        `${live} must stay protected`,
      );
    }

    const dry = run(directory, ["clean", "--with", "assets", "--dry-run", "--json"]);
    assert.equal(dry.status, 1, `asset dry-run exit: ${dry.stderr}`);
    const planned = JSON.parse(dry.stdout);
    assert.equal(planned.action, "remove-asset");
    assert.deepEqual(planned.removals.map((removal) => removal.subject).sort(), [
      "public/comment.png",
      "public/unused.png",
    ]);
    assert.deepEqual(planned.skipped, ["public/dead.png"]);

    const applied = run(directory, ["clean", "--with", "assets", "--json"]);
    assert.equal(applied.status, 0, `asset apply exit: ${applied.stderr} ${applied.stdout}`);
    const output = JSON.parse(applied.stdout);
    assert.equal(output.outcome, "verified");
    assert.equal(output.action, "remove-asset");
    const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
    assert.equal(receipt.batch.action, "remove-asset");
    assert.equal(receipt.deletionCoverage.verdict, "complete");

    const names = branches(directory, "shrike/cleanup-surface-*");
    assert.equal(names.length, 1, "expected one asset surface branch");
    assert.ok(!branchHasFile(directory, names[0], "public/comment.png"), "the unreferenced asset survived");
    assert.ok(!branchHasFile(directory, names[0], "public/unused.png"), "the unreferenced asset survived");
    for (const kept of [
      "public/dead.png", "public/used.png", "public/nested/nested.png", "public/css.png",
    ]) {
      assert.ok(branchHasFile(directory, names[0], kept), `${kept} must stay in the tree`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

scenario("a dynamic asset URL fails closed", () => {
  const directory = makeRepo("asset-dynamic");
  try {
    assetFixture(directory, { dynamic: true });
    const report = run(directory, ["report", "--with", "assets", "--json"]);
    assert.ok(report.status === 0 || report.status === 1, `dynamic asset report exit: ${report.stderr}`);
    const parsed = JSON.parse(report.stdout);
    assert.equal(
      parsed.candidates.some((candidate) => candidate.kind === "unused-asset"),
      false,
      "dynamic asset URL must suppress asset candidates",
    );
    assert.ok(
      parsed.diagnostics.groups.some((group) => group.code === "surface-incomplete"),
      `dynamic asset diagnostic missing: ${JSON.stringify(parsed.diagnostics)}`,
    );

    const applied = run(directory, ["clean", "--with", "assets", "--dry-run", "--json"]);
    assert.equal(applied.status, 4, `expected exit 4, got ${applied.status}: ${applied.stderr}`);
    assert.match(applied.stderr, /incomplete/);
    assert.equal(branches(directory, "shrike/cleanup-surface-*").length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

if (failures.length > 0) {
  console.error(`FAIL: ${failures.length} surface scenario(s) failed`);
  process.exit(1);
}
console.log("OK: surface e2e (verified env, all families, graph-aware assets, fail-closed, rejected revert)");
