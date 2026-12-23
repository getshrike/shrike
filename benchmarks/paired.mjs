#!/usr/bin/env node
/**
 * Compare engine builds on a real repository.
 *
 * Shared runners drift by more than most changes are worth, so two runs taken
 * one after the other cannot be compared. Every round here runs every engine
 * back to back, rotates which goes first, and compares within the round. The
 * first engine also competes against itself, which shows what this design still
 * calls a difference when there is none.
 *
 *   node benchmarks/paired.mjs --repo <git repository> \
 *     --engine base=<path> --engine head=<path> [--rounds 7] [--in-place]
 *
 * Lanes:
 *   cold    empty cache
 *   warm    nothing changed
 *   edit    one source file changed
 *   commit  the same commit again, as `delta` and `report` ask for it
 *
 * The run uses a temporary clone, which has no node_modules. `--in-place` uses
 * the repository itself, with whatever is installed there; it edits one tracked
 * file and restores it.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { median, medianCI } from "./lib/stats.mjs";

const { values: flags } = parseArgs({
  options: {
    repo: { type: "string" },
    engine: { type: "string", multiple: true },
    rounds: { type: "string", default: "7" },
    "in-place": { type: "boolean", default: false },
  },
});
const rounds = Number(flags.rounds);
if (!flags.repo || !flags.engine?.length || !Number.isInteger(rounds) || rounds < 2) {
  console.error("usage: paired.mjs --repo <directory> --engine <name>=<path> [--engine ...] [--rounds N>=2] [--in-place]");
  process.exit(2);
}
const engines = flags.engine.map((value) => {
  const at = value.indexOf("=");
  return { name: value.slice(0, at), path: resolve(value.slice(at + 1)) };
});
engines.push({ name: `${engines[0].name} (again)`, path: engines[0].path });

const work = mkdtempSync(join(tmpdir(), "shrike-paired-"));
const git = (directory, ...args) =>
  execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", maxBuffer: 2 ** 28 });
let root = resolve(flags.repo);
if (!flags["in-place"]) {
  const clone = join(work, "repo");
  execFileSync("git", ["clone", "-q", "--shared", root, clone], { stdio: "inherit" });
  root = clone;
}
const commit = git(root, "rev-parse", "HEAD").trim();

function run(engine, cache, extra = {}) {
  const input = `${JSON.stringify({
    protocolVersion: "1.0",
    id: "paired",
    command: "analyze",
    payload: { root, config: {}, cacheDir: join(work, cache), includeGraph: false, ...extra },
  })}\n`;
  const started = performance.now();
  const child = spawnSync(engine.path, [], { input, maxBuffer: 2 ** 30, env: { ...process.env, SHRIKE_TIMING: "1" } });
  const ms = performance.now() - started;
  if (child.status !== 0) throw new Error(`${engine.name}: ${child.stderr}`);
  const response = JSON.parse(child.stdout.toString("utf8"));
  if (!response.ok) throw new Error(`${engine.name}: ${JSON.stringify(response.error)}`);
  return { ms, misses: Number(/summary_misses=(\d+)/.exec(child.stderr.toString())?.[1] ?? Number.NaN) };
}

/** One round: every engine once, in an order that rotates between rounds. */
function round(index, action) {
  for (let offset = 0; offset < engines.length; offset += 1) {
    const position = (index + offset) % engines.length;
    action(engines[position], position);
  }
}

const sources = git(root, "ls-files", "-z").split("\0")
  .filter((path) => /\.tsx?$/.test(path) && !/\.d\.ts$/.test(path));
const target = sources[Math.floor(sources.length / 2)];
if (!target) throw new Error("the repository has no TypeScript file to edit");
const original = readFileSync(join(root, target));

const lanes = { cold: [], warm: [], edit: [], commit: [] };
for (const lane of Object.values(lanes)) for (let i = 0; i < engines.length; i += 1) lane.push([]);
const misses = engines.map(() => Number.NaN);
try {
  // Fill every cache first. This also warms the page cache for the cold lane.
  round(0, (engine, position) => {
    run(engine, `cache-${position}`);
    run(engine, `cache-${position}`, { gitCommit: commit });
  });
  for (let index = 0; index < rounds; index += 1) {
    round(index, (engine, position) => {
      rmSync(join(work, "cold"), { recursive: true, force: true });
      lanes.cold[position].push(run(engine, "cold").ms);
    });
    round(index, (engine, position) => lanes.warm[position].push(run(engine, `cache-${position}`).ms));
    round(index, (engine, position) => {
      lanes.commit[position].push(run(engine, `cache-${position}`, { gitCommit: commit }).ms);
    });
    // A new export each round, so no round can be answered by an earlier one.
    writeFileSync(join(root, target), `${original.toString("utf8")}\nexport const pairedEdit${index} = ${index};\n`);
    round(index, (engine, position) => {
      const result = run(engine, `cache-${position}`);
      lanes.edit[position].push(result.ms);
      misses[position] = result.misses;
    });
    writeFileSync(join(root, target), original);
    round(index, (engine, position) => run(engine, `cache-${position}`));
  }
} finally {
  writeFileSync(join(root, target), original);
  rmSync(work, { recursive: true, force: true });
}

const tenth = (value) => Math.round(value * 10) / 10;
const report = {
  repository: basename(resolve(flags.repo)),
  commit,
  sourceFiles: sources.length,
  installed: flags["in-place"],
  rounds,
  editedFile: target,
  engines: engines.map((engine, position) => ({
    name: engine.name,
    reparsedAfterEdit: misses[position],
    lanes: Object.fromEntries(Object.entries(lanes).map(([lane, samples]) => {
      const percent = samples[position].map((ms, index) => 100 * (ms / samples[0][index] - 1));
      return [lane, {
        medianMs: tenth(median(samples[position])),
        ...(position === 0 ? {} : {
          changePercent: tenth(median(percent)),
          interval95: medianCI(percent).map(tenth),
        }),
      }];
    })),
  })),
};
console.log(JSON.stringify(report, null, 2));
