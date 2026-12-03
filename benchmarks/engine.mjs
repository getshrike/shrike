#!/usr/bin/env node
/**
 * Raw engine benchmark: cold/warm analyze latency, snapshot determinism,
 * ground-truth recall, and the delta command on a planted one-file edit.
 * Complements run.mjs, which measures whole CLIs against competitors.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { generate } from "./lib/generate.mjs";
import { scoreCorpus, filterTruth } from "./lib/score.mjs";
import { summarize } from "./lib/stats.mjs";
import { ROOT } from "./lib/tools.mjs";

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : fallback;
}
const files = Number(flag("files", "10000"));
const seed = Number(flag("seed", "42"));
const runs = Number(flag("runs", "5"));
const warmups = Number(flag("warmups", "3"));
const out = resolve(flag("out", "benchmarks/results/engine.json"));
const engine = process.env.SHRIKE_ENGINE
  ?? [join(ROOT, "target", "release", "shrike-engine"), join(ROOT, "target", "debug", "shrike-engine")].find((path) => existsSync(path));
if (!engine || !existsSync(engine)) {
  console.error("SKIP: build shrike-engine first (cargo build --release -p shrike-engine)");
  process.exit(4);
}

const scratch = process.env.SHRIKE_BENCH_SCRATCH
  ?? (existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir());
const root = mkdtempSync(join(scratch, "shrike-engine-bench-"));
const responses = join(root, ".responses");
mkdirSync(responses, { recursive: true });
const generated = generate({ out: join(root, "repo"), seed, files });
const corpus = join(root, "repo");
const truth = JSON.parse(readFileSync(join(corpus, "truth.json"), "utf8"));
const cache = join(corpus, ".shrike", "cache");

function request(id, command = "analyze", payload = { root: corpus, config: {} }) {
  return `${JSON.stringify({ protocolVersion: "1.0", id, command, payload })}\n`;
}

function peakRss(pid) {
  try {
    const match = readFileSync(`/proc/${pid}/status`, "utf8").match(/VmHWM:\s+(\d+)\s+kB/);
    return match ? Number(match[1]) : 0;
  } catch { return 0; }
}

function invoke(line, id) {
  return new Promise((done, reject) => {
    const path = join(responses, `${id}.json`);
    const output = openSync(path, "w");
    const started = performance.now();
    const child = spawn(engine, [], { stdio: ["pipe", output, "pipe"] });
    let stderr = "";
    let rss = 0;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const poll = setInterval(() => { rss = Math.max(rss, peakRss(child.pid)); }, 10);
    child.on("close", (code) => {
      clearInterval(poll);
      closeSync(output);
      const ms = performance.now() - started;
      let text = "";
      try { text = readFileSync(path, "utf8"); } finally { unlinkSync(path); }
      if (code !== 0) { reject(new Error(`engine ${id} exited ${code}: ${stderr.slice(0, 300)}`)); return; }
      const response = JSON.parse(text.split("\n").find((value) => value.trim()) ?? "null");
      if (!response?.ok) { reject(new Error(`engine ${id}: ${JSON.stringify(response?.error)}`)); return; }
      done({ ms, rss, result: response.result });
    });
    child.stdin.end(line);
  });
}

function toReported(snapshot) {
  return {
    files: new Set(snapshot.unusedFiles ?? []),
    symbols: new Set((snapshot.candidates ?? []).map((value) => typeof value === "string" ? value : value.symbol)),
    deps: new Set(),
    members: 0,
  };
}

try {
  rmSync(cache, { recursive: true, force: true });
  const cold = await invoke(request("cold"), "cold");
  const second = await invoke(request("determinism"), "determinism");
  const identical = JSON.stringify(cold.result.snapshot) === JSON.stringify(second.result.snapshot);
  for (let index = 0; index < warmups; index += 1) await invoke(request(`warmup-${index}`), `warmup-${index}`);
  const warm = [];
  for (let index = 0; index < runs; index += 1) warm.push(await invoke(request(`warm-${index}`), `warm-${index}`));

  // Delta: remove the only use of the planted Dashboard component.
  const page = join(corpus, truth.delta.edit);
  const source = readFileSync(page, "utf8");
  const edited = source.split("\n").filter((line) => !line.includes("Dashboard")).join("\n");
  writeFileSync(page, edited);
  let deltaRuns = [];
  let deltaHit = false;
  let deltaResultMode = "inline";
  try {
    const head = await invoke(request("delta-head"), "delta-head");
    const baseKey = cold.result.snapshotKey;
    const headKey = head.result.snapshotKey;
    const deltaMode = baseKey && headKey ? "cache-handle" : "inline";
    for (let index = 0; index < runs; index += 1) {
      const meta = {
        baseRef: "engine-base",
        baseCommit: "engine-base",
        headCommit: "engine-head",
        dirty: false,
      };
      const payload = deltaMode === "cache-handle"
        ? {
            ...meta,
            baseSnapshotKey: { cacheDir: cache, key: baseKey },
            headSnapshotKey: { cacheDir: cache, key: headKey },
          }
        : {
            ...meta,
            baseSnapshot: cold.result.snapshot,
            headSnapshot: head.result.snapshot,
          };
      deltaRuns.push(await invoke(request(`delta-${index}`, "delta", payload), `delta-${index}`));
    }
    deltaHit = (deltaRuns[0]?.result?.newlyDead ?? []).some((item) => item.symbol === truth.delta.symbol);
    deltaResultMode = deltaMode;
  } finally {
    writeFileSync(page, source);
  }

  const score = scoreCorpus(corpus, filterTruth(truth, ["symbol", "file"]), toReported(cold.result.snapshot));
  const warmSeconds = warm.map((value) => value.ms / 1000);
  const deltaSeconds = deltaRuns.map((value) => value.ms / 1000);
  const result = {
    schemaVersion: "1.0",
    engine,
    seed,
    requestedFiles: files,
    sourceFiles: generated.sourceFiles,
    runs,
    warmups,
    coldMs: Math.round(cold.ms),
    coldRssMb: Math.round(cold.rss / 1024),
    warm: summarize(warmSeconds),
    delta: { ...summarize(deltaSeconds), hit: deltaHit, expected: truth.delta.symbol, mode: deltaResultMode },
    determinism: identical,
    truth: {
      precision: score.precision,
      recall: score.recall,
      f1: score.f1,
      tp: score.tp,
      fp: score.fp,
      fn: score.fn,
      casePass: `${score.casePass}/${score.caseCount}`,
    },
  };
  mkdirSync(resolve(out, ".."), { recursive: true });
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  // Structural failures gate; accuracy deviations are observations, not gate
  // failures, because a competing tool's score is not a CI condition.
  if (!identical || !deltaHit) process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
