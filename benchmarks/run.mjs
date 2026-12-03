#!/usr/bin/env node
/**
 * Empirical benchmark runner: accuracy on independent labels and paired speed
 * measurement. Writes one JSON artifact. See METHODOLOGY.md for the contract.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { arch, cpus, hostname, loadavg, release, tmpdir, totalmem, type } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { generate, generateClean } from "./lib/generate.mjs";
import { scoreCorpus, filterTruth } from "./lib/score.mjs";
import { summarize, pairedRatioCI, median } from "./lib/stats.mjs";
import { CACHE_DIRS, DEFAULT_WORK, ROOT, TOOLS, availableTools, resolveTools, toolVersions } from "./lib/tools.mjs";

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : fallback;
}
const has = (name) => argv.includes(`--${name}`);

const out = resolve(flag("out", "benchmarks/results/2026-12-02.json"));
const seed = Number(flag("seed", "42"));
const files = Number(flag("files", "1000"));
const rounds = Number(flag("rounds", "5"));
const warmups = Number(flag("warmups", "2"));
const work = resolve(flag("work", DEFAULT_WORK));
const requested = (flag("tools", Object.keys(TOOLS).join(","))).split(",").map((s) => s.trim()).filter(Boolean);
const mode = flag("mode", "all");
const realFixtures = has("no-real") ? [] : flag("real", "requo,vite,query,preact").split(",").filter(Boolean).map((value) => value.trim());
const scratch = process.env.SHRIKE_BENCH_SCRATCH
  ?? (existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir());
const fixtureRoot = mkdtempSync(join(scratch, "shrike-bench-fixtures-"));
const rawRoot = join(fixtureRoot, "raw");
mkdirSync(rawRoot, { recursive: true });

const tools = resolveTools(work);
const { present, missing } = availableTools(tools, requested);
const versions = toolVersions(tools, present);
const git = (args) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8" }).stdout.trim();

function clearCaches(root) {
  for (const cache of CACHE_DIRS) rmSync(join(root, cache), { recursive: true, force: true });
}

function children(pid) {
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number);
  } catch { return []; }
}

function rssKb(pid) {
  try {
    const match = readFileSync(`/proc/${pid}/status`, "utf8").match(/VmHWM:\s+(\d+)\s+kB/);
    return match ? Number(match[1]) : 0;
  } catch { return 0; }
}

/** Spawn one tool, capturing output to files (avoids pipe truncation). */
async function invoke(name, root, warm, tag) {
  const adapter = TOOLS[name];
  const { argv: command, env: extraEnv } = adapter.command(tools, warm);
  if (!command[0]) return { valid: false, reason: "tool unavailable", exit: null, ms: 0, peakRssKb: null, report: null };
  const stdoutPath = join(rawRoot, `${tag}-${name}.out`);
  const stderrPath = join(rawRoot, `${tag}-${name}.err`);
  const output = openSyncCapture(stdoutPath);
  const error = openSyncCapture(stderrPath);
  const started = performance.now();
  const child = spawn(command[0], command.slice(1), {
    cwd: root,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", ...extraEnv },
    stdio: ["ignore", output, error],
  });
  const pids = new Set(child.pid ? [child.pid] : []);
  let peakRssKb = 0;
  const poll = setInterval(() => {
    for (const pid of [...pids]) for (const next of children(pid)) pids.add(next);
    for (const pid of pids) peakRssKb = Math.max(peakRssKb, rssKb(pid));
  }, 10);
  const outcome = await new Promise((done) => {
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; done(result); } };
    child.on("error", (errorText) => finish({ kind: "error", error: String(errorText) }));
    child.on("close", (code, signal) => finish({ kind: "close", code, signal }));
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } finish({ kind: "timeout" }); }, 300000);
    child.on("close", () => clearTimeout(timer));
    child.on("error", () => clearTimeout(timer));
  });
  const ms = performance.now() - started;
  clearInterval(poll);
  closeSyncCapture(output);
  closeSyncCapture(error);
  let text = "";
  let stderr = "";
  try { text = readFileSync(stdoutPath, "utf8"); } catch { /* empty */ }
  try { stderr = readFileSync(stderrPath, "utf8"); } catch { /* empty */ }
  const report = adapter.parse(text, root);
  const exit = outcome.code ?? null;
  const valid = outcome.kind === "close" && adapter.exits.includes(exit) && report !== null;
  const bytes = Buffer.byteLength(text);
  return {
    valid,
    reason: valid ? null : outcome.kind === "timeout" ? "timeout" : outcome.kind === "error" ? outcome.error : `exit ${exit} / unparseable`,
    exit,
    ms,
    peakRssKb: peakRssKb || null,
    report,
    bytes,
    stderr: valid ? null : stderr.slice(-600),
  };
}

function openSyncCapture(path) { return openSync(path, "w"); }
function closeSyncCapture(fd) { try { closeSync(fd); } catch { /* already closed */ } }

function countFindings(report) {
  return report ? report.symbols.size + report.files.size + report.deps.size : null;
}

async function accuracyFixture(name, root, truth, names) {
  const results = {};
  for (const tool of names) {
    clearCaches(root);
    const run = await invoke(tool, root, false, `accuracy-${name}`);
    const scopes = TOOLS[tool].scope;
    const score = run.report && truth
      ? scoreCorpus(root, filterTruth(truth, scopes), run.report)
      : null;
    results[tool] = {
      valid: run.valid,
      reason: run.reason,
      exit: run.exit,
      seconds: run.ms / 1000,
      peakRssMb: run.peakRssKb === null ? null : Math.round(run.peakRssKb / 1024),
      findings: countFindings(run.report),
      bytes: run.bytes ?? 0,
      score,
      stderr: run.stderr,
    };
  }
  return results;
}

async function timedFixture(name, root, names) {
  const lanes = {};
  for (const warm of [false, true]) {
    const samples = Object.fromEntries(names.map((tool) => [tool, []]));
    const rss = Object.fromEntries(names.map((tool) => [tool, []]));
    const validity = Object.fromEntries(names.map((tool) => [tool, { valid: 0, invalid: 0, findings: [], reasons: [] }]));
    let seedRun = null;
    if (warm) {
      const order = rotate(names, 0);
      for (const tool of order) {
        clearCaches(root);
        const run = await invoke(tool, root, true, `${name}-warm-populate`);
        if (!run.valid) validity[tool].reasons.push(run.reason);
      }
      seedRun = true;
    }
    void seedRun;
    for (let index = 0; index < warmups + rounds; index += 1) {
      const order = rotate(names, index);
      for (const tool of order) {
        if (!warm) clearCaches(root);
        const run = await invoke(tool, root, warm, `${name}-${warm ? "warm" : "cold"}-${index}`);
        if (run.valid) {
          if (index >= warmups) {
            samples[tool].push(run.ms / 1000);
            if (run.peakRssKb !== null) rss[tool].push(run.peakRssKb / 1024);
            validity[tool].findings.push(countFindings(run.report));
          }
          validity[tool].valid += 1;
        } else {
          validity[tool].invalid += 1;
          if (validity[tool].reasons.length < 3) validity[tool].reasons.push(run.reason);
        }
      }
    }
    lanes[warm ? "warm" : "cold"] = {
      tools: Object.fromEntries(names.map((tool) => [tool, {
        stats: summarize(samples[tool]),
        peakRssMb: rss[tool].length ? Math.max(...rss[tool]) : null,
        ...validity[tool],
      }])),
      samples,
    };
  }
  return lanes;
}

function rotate(values, index) {
  if (!values.length) return values;
  const offset = index % values.length;
  return [...values.slice(offset), ...values.slice(0, offset)];
}

async function main() {
  if (!existsSync(tools.engine) && present.includes("shrike")) {
    throw new Error("build shrike-engine first: cargo build --release -p shrike-engine");
  }
  const corpus = join(fixtureRoot, `corpus-${seed}-${files}`);
  const clean = join(fixtureRoot, `clean-${seed}`);
  const generated = generate({ out: corpus, seed, files });
  const control = generateClean({ out: clean, seed, files: Math.min(200, files) });
  const truth = JSON.parse(readFileSync(join(corpus, "truth.json"), "utf8"));
  const cleanTruth = JSON.parse(readFileSync(join(clean, "truth.json"), "utf8"));

  const environment = {
    host: hostname(),
    platform: `${process.platform} ${process.arch}`,
    release: requireOsRelease(),
    cpus: cpusModel(),
    logicalCpus: cpusLength(),
    node: process.version,
    loadAverage: requireOs().loadavg().map((value) => Number(value.toFixed(3))),
    commit: git(["rev-parse", "HEAD"]),
    nodeBin: process.execPath,
  };

  const result = {
    schemaVersion: "2.0",
    observedAt: new Date().toISOString(),
    method: "benchmarks/METHODOLOGY.md",
    seed,
    requestedFiles: files,
    rounds,
    warmups,
    environment,
    versions,
    commands: Object.fromEntries(present.map((name) => [name, TOOLS[name].command(tools, false).argv.join(" ")])),
    cacheDirs: CACHE_DIRS,
    missingTools: missing,
    corpus: {
      digest: digestOf(corpus),
      sourceFiles: generated.sourceFiles,
      labeledItems: generated.labeledItems,
      cases: truth.cases.length,
      truth,
      cleanDigest: digestOf(clean),
      cleanSourceFiles: control.sourceFiles,
      cleanTruth,
    },
  };

  if (mode === "accuracy" || mode === "all") {
    process.stderr.write("accuracy: labeled corpus\n");
    result.accuracy = {
      corpus: await accuracyFixture("corpus", corpus, truth, present),
      zeroControl: await accuracyFixture("clean", clean, cleanTruth, present),
    };
  }

  if (mode === "perf" || mode === "all") {
    result.performance = {};
    process.stderr.write(`speed: generated corpus (${files} files)\n`);
    result.performance.corpus = await timedFixture("corpus", corpus, present);
    process.stderr.write("speed: zero-control\n");
    result.performance.zeroControl = await timedFixture("clean", clean, present);
    if (realFixtures.length) {
      for (const name of realFixtures) {
        const root = join(work, "repos", name);
        if (!existsSync(root)) continue;
        process.stderr.write(`speed: ${name}\n`);
        const sourceFiles = countSourceFiles(root);
        result.performance[name] = { sourceFiles, ...(await timedFixture(name, root, present)) };
      }
    }
    result.pairwise = pairwise(result.performance, present);
  }

  mkdirSync(resolve(out, ".."), { recursive: true });
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`wrote ${out}`);
  console.log(summaryLine(result));
  if (!has("keep")) rmSync(fixtureRoot, { recursive: true, force: true });
  else console.log(`kept fixtures at ${fixtureRoot}`);
}

function cpusModel() { return cpus()[0]?.model ?? "unknown"; }
function cpusLength() { return cpus().length; }
function requireOsRelease() { return `${type()} ${release()}`; }
function requireOs() { return { loadavg }; }

function digestOf(root) {
  const hash = createHash("sha256");
  const files = [];
  const walk = (prefix) => {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!["node_modules", ".git", ".shrike", ".fallow", ".knip"].includes(entry.name)) walk(path);
      } else if (entry.name !== "truth.json" && entry.name !== "benchmarks.json") {
        files.push(path);
      }
    }
  };
  walk("");
  for (const path of files.sort()) { hash.update(path); hash.update(readFileSync(join(root, path))); }
  return hash.digest("hex");
}

function countSourceFiles(root) {
  let count = 0;
  const walk = (prefix) => {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!["node_modules", ".git", ".shrike", ".fallow", ".knip", ".next", "dist", "build"].includes(entry.name)) walk(path);
      } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) count += 1;
    }
  };
  try { walk(""); } catch { return 0; }
  return count;
}

function pairwise(performance, names) {
  const result = {};
  const baseline = "shrike";
  for (const [fixture, data] of Object.entries(performance)) {
    if (!data.cold) continue;
    result[fixture] = {};
    for (const lane of ["cold", "warm"]) {
      const shrike = data[lane]?.samples?.[baseline] ?? [];
      result[fixture][lane] = {};
      for (const tool of names) {
        if (tool === baseline) continue;
        const other = data[lane]?.samples?.[tool] ?? [];
        if (!shrike.length || !other.length) continue;
        const ratio = median(other) / Math.max(median(shrike), 1e-9);
        result[fixture][lane][tool] = {
          ratio,
          ci: pairedRatioCI(shrike, other),
          complete: shrike.length === rounds && other.length === rounds,
        };
      }
    }
  }
  return result;
}

function summaryLine(result) {
  const lines = [];
  if (result.accuracy) {
    for (const [name, fixture] of Object.entries(result.accuracy.corpus)) {
      if (!fixture.score) { lines.push(`accuracy ${name}/${name}: invalid (${fixture.reason})`); continue; }
      const score = fixture.score;
      lines.push(`accuracy ${name}: P=${pct(score.precision)} R=${pct(score.recall)} F1=${pct(score.f1)} cases=${score.casePass}/${score.caseCount}`);
    }
  }
  return lines.join("\n");
}
function pct(value) { return value === null ? "—" : `${(value * 100).toFixed(1)}%`; }

main().catch((error) => { console.error(error.stack ?? error); process.exitCode = 1; });
