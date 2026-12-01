#!/usr/bin/env node
/**
 * Benchmark ground-truth gate.
 *
 * Generates the deterministic 200-file monorepo, runs `analyze` and a `delta`
 * against the planted edit, and requires exact agreement with `truth.json`:
 * every planted dead symbol and file reported, nothing live reported, no trap
 * reported, and the planted component in `newlyDead`. Timings are not gated.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { engineRequest } from "./lib/engine.mjs";
import { scoreTruth, truthFailed } from "../benchmarks/truth.mjs";

const root = resolve(new URL("..", import.meta.url).pathname);
const engine = [process.env.SHRIKE_ENGINE, join(root, "target", "debug", "shrike-engine"), join(root, "target", "release", "shrike-engine")]
  .find((path) => typeof path === "string" && existsSync(path));
if (engine === undefined) {
  console.error("SKIP: shrike-engine is not built");
  process.exit(4);
}

const files = 200;
const directory = mkdtempSync(join(tmpdir(), "shrike-benchmark-truth-"));
const cache = mkdtempSync(join(tmpdir(), "shrike-benchmark-cache-"));
try {
  const generated = spawnSync(
    process.execPath,
    [join(root, "benchmarks", "generate.mjs"), "--out", directory, "--files", String(files), "--seed", "42"],
    { encoding: "utf8" },
  );
  if (generated.status !== 0) throw new Error(`generator failed: ${generated.stderr}`);
  const truth = JSON.parse(readFileSync(join(directory, "truth.json"), "utf8"));

  const cold = await engineRequest(
    engine,
    "analyze",
    { root: directory, config: {}, cacheDir: join(cache, "cold") },
    { id: "truth-cold" },
  );

  // Same edit as the harness: drop the dashboard import and its only render.
  const page = join(directory, "apps", "web", "app", "page.tsx");
  writeFileSync(
    page,
    readFileSync(page, "utf8")
      .split("\n")
      .filter((line) => !line.includes("Dashboard"))
      .join("\n"),
  );
  const head = await engineRequest(
    engine,
    "analyze",
    { root: directory, config: {}, cacheDir: join(cache, "head") },
    { id: "truth-head" },
  );
  const delta = await engineRequest(
    engine,
    "delta",
    {
      baseSnapshot: cold.snapshot,
      headSnapshot: head.snapshot,
      baseRef: "truth-base",
      baseCommit: "truth-base",
      headCommit: "truth-head",
      dirty: false,
    },
    { id: "truth-delta" },
  );

  const report = scoreTruth(cold.snapshot, truth);
  const deltaHit = (delta.newlyDead ?? []).some((item) => item.symbol === truth.delta.symbol);
  if (truthFailed(report) || !deltaHit) {
    console.error(JSON.stringify({ truth: report, deltaExpected: truth.delta.symbol, deltaHit }, null, 2));
    process.exit(1);
  }
  console.log(
    `OK: benchmark truth at ${files} files; ${report.candidates} candidates, ` +
      "0 missing, 0 unexpected, 0 traps, 0 missing live, delta detected",
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
  rmSync(cache, { recursive: true, force: true });
}
