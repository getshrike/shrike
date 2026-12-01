#!/usr/bin/env node
/**
 * Deterministic engine benchmark.
 *
 * Generates a synthetic repository, then measures cold and warm `analyze`
 * latency with three warmups and five measured runs. Peak RSS is sampled from
 * `/proc/<pid>/status`. Results are printed as JSON for the tracker.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scoreTruth, truthFailed } from "./truth.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}
const files = Number(flag("files", "10000"));
const seed = Number(flag("seed", "42"));
const runs = Number(flag("runs", "5"));
const warmups = Number(flag("warmups", "3"));
const analysis = flag("analysis", null);
const engine = process.env.SHRIKE_ENGINE ?? [join(root, "target", "release", "shrike-engine"), join(root, "target", "debug", "shrike-engine")].find((path) => existsSync(path));
if (!engine || !existsSync(engine)) {
  console.error("SKIP: build shrike-engine first (cargo build --release -p shrike-engine)");
  process.exit(4);
}
const directory = mkdtempSync(join(tmpdir(), `shrike-bench-${files}-`));
const responses = mkdtempSync(join(tmpdir(), "shrike-bench-responses-"));
const truthPath = join(directory, "truth.json");
function readTruth() {
  return existsSync(truthPath) ? JSON.parse(readFileSync(truthPath, "utf8")) : null;
}

function request(id, command = "analyze", payload = { root: directory, config: {} }) {
  return `${JSON.stringify({ protocolVersion: "1.0", id, command, payload })}\n`;
}

function peakRss(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const match = status.match(/VmHWM:\s+(\d+) kB/);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

function run(id) {
  return invoke(request(id), id).then(({ ms, rssKb, response }) => ({
    ms,
    rssKb,
    snapshot: response.result.snapshot,
  }));
}

/** Analyze the tree of a Git commit through the object database. */
function runCommit(id, commit) {
  const payload = { root: directory, config: {}, gitCommit: commit };
  return invoke(request(id, "analyze", payload), id).then(({ ms, rssKb, response }) => ({
    ms,
    rssKb,
    snapshot: response.result.snapshot,
  }));
}

function git(args) {
  const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function hasGit() {
  return spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
}

function runDelta(id, baseSnapshot, headSnapshot) {
  const payload = {
    baseSnapshot,
    headSnapshot,
    baseRef: "bench-base",
    baseCommit: "bench-base",
    headCommit: "bench-head",
    dirty: false,
  };
  return invoke(request(id, "delta", payload), id).then(({ ms, rssKb, response }) => ({
    ms,
    rssKb,
    report: response.result,
  }));
}

function invoke(line, id) {
  return new Promise((resolveRun, reject) => {
    const started = process.hrtime.bigint();
    // Stream the response to a file instead of accumulating it in a string:
    // the 10k snapshot is tens of megabytes, and V8 caps string length.
    const responsePath = join(responses, `${id}.json`);
    const output = openSync(responsePath, "w");
    const child = spawn(engine, [], { stdio: ["pipe", output, "pipe"] });
    let stderr = "";
    let rssKb = 0;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const poll = setInterval(() => { rssKb = Math.max(rssKb, peakRss(child.pid)); }, 10);
    child.on("close", (code) => {
      clearInterval(poll);
      closeSync(output);
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      let text = null;
      try {
        text = readFileSync(responsePath, "utf8");
      } finally {
        unlinkSync(responsePath);
      }
      if (code !== 0) {
        reject(new Error(`engine failed (${code}) on ${id}: ${stderr.slice(0, 400)}`));
        return;
      }
      const line = text.split("\n").find((value) => value.trim().length > 0);
      if (!line) {
        reject(new Error(`engine produced no response on ${id}`));
        return;
      }
      const response = JSON.parse(line);
      if (!response.ok) {
        reject(new Error(`engine error on ${id}: ${JSON.stringify(response.error)}`));
        return;
      }
      resolveRun({ ms, rssKb: rssKb || null, response });
    });
    child.stdin.end(line);
  });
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

try {
  const generated = spawnSync(process.execPath, ["benchmarks/generate.mjs", "--out", directory, "--files", String(files), "--seed", String(seed)], { cwd: root, encoding: "utf8" });
  if (generated.status !== 0) throw new Error(`generator failed: ${generated.stderr}`);
  rmSync(join(directory, ".shrike"), { recursive: true, force: true });

  // Opt-in analyses are measured on the same generated repository. They run
  // after the snapshot cache is warm so the number reflects the analysis, not
  // discovery.
  if (analysis) {
    const supported = new Set(["dupes", "health", "arch", "flags", "style", "security"]);
    if (!supported.has(analysis)) {
      throw new Error(`unknown --analysis ${analysis}; expected ${[...supported].join(", ")}`);
    }
    // Options without a serde default must be sent explicitly. The CLI fills
    // these from config; the benchmark uses the documented defaults.
    const options = analysis === "health"
      ? { complexityThreshold: 20, crapThreshold: 30, hotspots: false, coverage: [], churn: [] }
      : analysis === "style"
        ? { scope: "module", allowUnused: false }
        : {};
    const payload = {
      root: directory,
      config: {},
      cacheDir: join(directory, ".shrike", "cache"),
      ...(analysis === "security" ? {} : { options }),
    };
    const coldAnalysis = await invoke(request("analysis-cold", analysis, payload), "analysis-cold");
    for (let index = 0; index < warmups; index += 1) {
      await invoke(request(`analysis-warmup-${index}`, analysis, payload), `analysis-warmup-${index}`);
    }
    const measured = [];
    for (let index = 0; index < runs; index += 1) {
      measured.push(await invoke(request(`analysis-${index}`, analysis, payload), `analysis-${index}`));
    }
    const result = coldAnalysis.response.result;
    console.log(JSON.stringify({
      engine,
      analysis,
      files,
      coldMs: Math.round(coldAnalysis.ms),
      warmMs: Math.round(median(measured.map((value) => value.ms))),
      warmP95Ms: Math.round(p95(measured.map((value) => value.ms))),
      warmRunsMs: measured.map((value) => Math.round(value.ms)),
      peakRssMb: coldAnalysis.rssKb === null ? null : Math.round(coldAnalysis.rssKb / 1024),
      summary: result.summary ?? null,
      diagnostics: result.diagnostics?.length ?? 0,
    }, null, 2));
    rmSync(directory, { recursive: true, force: true });
    process.exit(0);
  }

  const cold = await run("cold");
  for (let index = 0; index < warmups; index += 1) await run(`warmup-${index}`);
  const warm = [];
  for (let index = 0; index < runs; index += 1) warm.push(await run(`warm-${index}`));

  // Delta and --base: commit the generated tree, remove the only use of the
  // dashboard component, then measure the snapshot delta and the pipeline
  // `delta --base` runs: analyze the base commit from the object database,
  // analyze the edited working tree, and diff. The package barrels stay
  // imported, so only the local component becomes newly dead. Restore the
  // source so the benchmark repo remains deterministic.
  const page = join(directory, "apps", "web", "app", "page.tsx");
  const pageSource = readFileSync(page, "utf8");
  const truth = readTruth();
  let deltaRuns = [];
  let deltaFindings = 0;
  let deltaHit = null;
  let baseCommit = null;
  const baseRuns = [];
  let baseDeltaFindings = 0;
  let baseDeltaHit = null;
  try {
    if (hasGit()) {
      git(["init", "--quiet"]);
      git(["add", "-A"]);
      git(["-c", "user.name=Shrike Benchmark", "-c", "user.email=bench@example.invalid", "commit", "--quiet", "-m", "benchmark base"]);
      baseCommit = git(["rev-parse", "HEAD"]);
    }
    const edited = pageSource
      .split("\n")
      .filter((line) => !line.includes("Dashboard"))
      .join("\n");
    writeFileSync(page, edited);
    const head = await run("delta-head");
    for (let index = 0; index < runs; index += 1) {
      deltaRuns.push(await runDelta(`delta-${index}`, cold.snapshot, head.snapshot));
    }
    const newlyDead = deltaRuns[0]?.report?.newlyDead ?? [];
    deltaFindings = newlyDead.length;
    if (truth?.delta?.symbol) {
      deltaHit = newlyDead.some((item) => item.symbol === truth.delta.symbol);
    }
    if (baseCommit !== null) {
      for (let index = 0; index < runs; index += 1) {
        const base = await runCommit(`base-${index}`, baseCommit);
        const current = await run(`base-head-${index}`);
        const diff = await runDelta(`base-delta-${index}`, base.snapshot, current.snapshot);
        const found = diff.report.newlyDead ?? [];
        baseRuns.push({
          baseMs: base.ms,
          headMs: current.ms,
          deltaMs: diff.ms,
          totalMs: base.ms + current.ms + diff.ms,
          findings: found.length,
          hit: truth?.delta?.symbol ? found.some((item) => item.symbol === truth.delta.symbol) : null,
        });
      }
      baseDeltaFindings = baseRuns[0]?.findings ?? 0;
      baseDeltaHit = baseRuns[0]?.hit ?? null;
    }
  } finally {
    writeFileSync(page, pageSource);
  }

  const truthReport = scoreTruth(cold.snapshot, truth);
  const report = {
    engine,
    requestedFiles: files,
    packages: truth?.packages?.length ?? null,
    files: cold.snapshot.files.length,
    symbols: cold.snapshot.symbols.length,
    candidates: cold.snapshot.candidates.length,
    coldMs: Math.round(cold.ms),
    warmMs: Math.round(median(warm.map((value) => value.ms))),
    warmP95Ms: Math.round(p95(warm.map((value) => value.ms))),
    warmRunsMs: warm.map((value) => Math.round(value.ms)),
    deltaMs: deltaRuns.length > 0 ? Math.round(median(deltaRuns.map((value) => value.ms))) : null,
    deltaP95Ms: deltaRuns.length > 0 ? Math.round(p95(deltaRuns.map((value) => value.ms))) : null,
    deltaRunsMs: deltaRuns.map((value) => Math.round(value.ms)),
    deltaFindings,
    deltaExpected: truth?.delta?.symbol ?? null,
    deltaHit,
    editMs: baseRuns.length > 0 ? Math.round(median(baseRuns.map((value) => value.headMs))) : null,
    baseCommit,
    baseMs: baseRuns.length > 0 ? Math.round(median(baseRuns.map((value) => value.baseMs))) : null,
    baseDeltaMs: baseRuns.length > 0 ? Math.round(median(baseRuns.map((value) => value.deltaMs))) : null,
    basePipelineMs: baseRuns.length > 0 ? Math.round(median(baseRuns.map((value) => value.totalMs))) : null,
    basePipelineP95Ms: baseRuns.length > 0 ? Math.round(p95(baseRuns.map((value) => value.totalMs))) : null,
    basePipelineRunsMs: baseRuns.map((value) => Math.round(value.totalMs)),
    baseDeltaFindings,
    baseDeltaHit,
    peakRssMb: cold.rssKb === null ? null : Math.round(cold.rssKb / 1024),
    cacheEntries: existsSync(join(directory, ".shrike", "cache", "snapshots")) ? readdirSync(join(directory, ".shrike", "cache", "snapshots")).length : 0,
    truth: truthReport,
  };
  console.log(JSON.stringify(report, null, 2));
  if (truthFailed(truthReport) || deltaHit === false || baseDeltaHit === false) process.exitCode = 1;
  if (process.env.SHRIKE_BENCH_KEEP === "1") console.error(`kept ${directory}`);
} finally {
  rmSync(responses, { recursive: true, force: true });
  if (process.env.SHRIKE_BENCH_KEEP !== "1") rmSync(directory, { recursive: true, force: true });
}
