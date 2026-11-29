#!/usr/bin/env node
/**
 * Cleanup-projection benchmark.
 *
 * Generates a synthetic repository with `benchmarks/generate.mjs`, then times
 * `shrike scan --cleanup --json` once cold and several times warm. Results are
 * printed as JSON; nothing is uploaded or written outside the temp fixture.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}
const files = Number(flag("files", "2000"));
const runs = Number(flag("runs", "5"));
const warmups = Number(flag("warmups", "2"));
const cli = join(root, "packages", "cli", "src", "main.ts");
const engine = process.env.SHRIKE_ENGINE ?? [
  join(root, "target", "release", "shrike-engine"),
  join(root, "target", "debug", "shrike-engine"),
].find((path) => existsSync(path));
if (!engine) {
  console.error("SKIP: build shrike-engine first (cargo build --release -p shrike-engine)");
  process.exit(4);
}

function run(directory) {
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [cli, "scan", "--cleanup", "--json"], {
    cwd: directory,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, SHRIKE_ENGINE: engine, NO_COLOR: "1" },
  });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`scan failed (${result.status}): ${result.stderr.slice(0, 400)}`);
  }
  const parsed = JSON.parse(result.stdout);
  return { ms, candidates: parsed.cleanup?.candidates?.length ?? 0 };
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function p95(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
}

const directory = mkdtempSync(join(tmpdir(), `shrike-cleanup-bench-${files}-`));
try {
  const generated = spawnSync(
    process.execPath,
    ["benchmarks/generate.mjs", "--out", directory, "--files", String(files)],
    { cwd: root, encoding: "utf8" },
  );
  if (generated.status !== 0) throw new Error(`generator failed: ${generated.stderr}`);
  rmSync(join(directory, ".shrike"), { recursive: true, force: true });

  const cold = run(directory);
  for (let index = 0; index < warmups; index += 1) run(directory);
  const warm = [];
  for (let index = 0; index < runs; index += 1) warm.push(run(directory));

  const times = warm.map((item) => item.ms);
  console.log(JSON.stringify({
    files,
    runs,
    coldMs: Number(cold.ms.toFixed(1)),
    warmMedianMs: Number(median(times).toFixed(1)),
    warmP95Ms: Number(p95(times).toFixed(1)),
    candidates: warm[0]?.candidates ?? 0,
  }, null, 2));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
