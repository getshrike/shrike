#!/usr/bin/env node
/**
 * Cleanup deletion-task benchmark gate.
 *
 * Runs the scoring unit tests, then executes the committed fixture tasks with
 * Shrike and asserts the expected coverage. Real-repository tasks and applied
 * runs are manual because they need checkouts and package-manager network
 * access; see `benchmarks/cleanup/README.md`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const engine = process.env.SHRIKE_ENGINE ?? [
  join(root, "target", "release", "shrike-engine"),
  join(root, "target", "debug", "shrike-engine"),
].find((path) => existsSync(path));
if (!engine) {
  console.error("SKIP: build shrike-engine first");
  process.exit(4);
}

const unit = spawnSync(process.execPath, ["--test", "benchmarks/cleanup/test/metrics.test.mjs"], {
  cwd: root,
  stdio: "inherit",
});
if (unit.status !== 0) process.exit(unit.status ?? 1);

const work = mkdtempSync(join(tmpdir(), "shrike-cleanup-benchmark-"));
const out = join(work, "summary.json");
try {
  const run = spawnSync(process.execPath, [
    "benchmarks/cleanup/run.mjs",
    "--tasks", "fixture-app,fixture-duplicates",
    "--tools", "shrike",
    "--work", work,
    "--out", out,
  ], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, SHRIKE_ENGINE: engine, NO_COLOR: "1" },
  });
  if (run.status !== 0) process.exit(run.status ?? 1);

  const summary = JSON.parse(readFileSync(out, "utf8"));
  const result = (task) => summary.results.find((entry) => entry.task === task && entry.tool === "shrike");
  const app = result("fixture-app");
  const duplicates = result("fixture-duplicates");
  const problems = [];
  if (!app || app.status !== "ok") problems.push(`fixture-app did not run: ${app?.error ?? "missing"}`);
  else {
    if (app.score?.deletionCoverage !== 1) {
      problems.push(`fixture-app deletion coverage ${app.score?.deletionCoverage}`);
    }
    if (app.score?.falsePositiveRate !== 0) {
      problems.push(`fixture-app false-positive rate ${app.score?.falsePositiveRate}`);
    }
  }
  if (!duplicates || duplicates.status !== "ok") {
    problems.push(`fixture-duplicates did not run: ${duplicates?.error ?? "missing"}`);
  } else if (duplicates.score?.deletionCoverage !== 1) {
    problems.push(`fixture-duplicates clone coverage ${duplicates.score?.deletionCoverage}`);
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`cleanup benchmark: ${problem}`);
    process.exit(1);
  }
  console.log(
    `cleanup benchmark: fixture-app ${(app.score.deletionCoverage * 100).toFixed(0)}% deletion, `
    + `${(app.score.falsePositiveRate * 100).toFixed(0)}% false positive; `
    + `fixture-duplicates ${(duplicates.score.deletionCoverage * 100).toFixed(0)}% clone coverage`,
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
