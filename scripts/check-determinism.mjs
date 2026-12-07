#!/usr/bin/env node
/**
 * Determinism gate for the analysis matrix.
 *
 * Every scenario runs in a fresh cache at 1, 2, 4, and 8 Rayon threads, plus a
 * second 1-thread run, and all serialized results must be byte-identical. The
 * finite matrix is the evidence for D5: a fresh cache and a different thread
 * count cannot change a byte, and the same configuration cannot either.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { engineRequest } from "./lib/engine.mjs";

const root = resolve(new URL("..", import.meta.url).pathname);
const engineCandidates = [
  process.env.SHRIKE_ENGINE,
  join(root, "target", "debug", "shrike-engine"),
  join(root, "target", "release", "shrike-engine"),
].filter((value) => typeof value === "string");
const engine = engineCandidates.find((value) => existsSync(value));
if (engine === undefined) {
  console.error("SKIP: shrike-engine is not built");
  process.exit(4);
}

const RUNS = [
  [1, "repeat-a"],
  [1, "repeat-b"],
  [2, "parallel-2"],
  [4, "parallel-4"],
  [8, "parallel-8"],
];

const cacheRoot = mkdtempSync(join(tmpdir(), "shrike-determinism-"));

function request(command, payload, threads, cacheName) {
  return engineRequest(
    engine,
    command,
    { ...payload, cacheDir: join(cacheRoot, cacheName) },
    { env: { RAYON_NUM_THREADS: String(threads) }, id: "determinism" },
  );
}

const failures = [];

async function assertByteIdentical(label, command, payload) {
  const outputs = [];
  for (const [threads, suffix] of RUNS) {
    const cacheName = `${label}-${threads}-${suffix}`.replace(/[^a-z0-9-]/gi, "-");
    try {
      outputs.push({
        threads,
        suffix,
        bytes: JSON.stringify(await request(command, payload, threads, cacheName)),
      });
    } catch (error) {
      failures.push(`${label}: ${threads}-thread ${suffix}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
  }
  const baseline = outputs[0].bytes;
  for (const output of outputs.slice(1)) {
    if (output.bytes !== baseline) {
      failures.push(
        `${label}: ${output.threads}-thread ${output.suffix} differs (${baseline.length} vs ${output.bytes.length} bytes)`,
      );
    }
  }
  if (baseline.includes(root)) failures.push(`${label}: result leaks an absolute path`);
}

const scenarios = [
  ["analyze", "fixtures/health/basic", null],
  ["dupes", "fixtures/duplication/family", { minTokens: 20, minLines: 3 }],
  ["health", "fixtures/health/basic", { complexityThreshold: 2, crapThreshold: 30, hotspots: false }],
  [
    "arch",
    "fixtures/architecture/zones",
    {
      preset: null,
      zones: [
        { name: "ui", include: ["src/ui/**"], allow: ["core"], deny: [] },
        { name: "data", include: ["src/data/**"], allow: [], deny: [] },
      ],
    },
  ],
  ["flags", "fixtures/flags/static", { providers: [], maxAgeDays: null }],
  ["style", "fixtures/styling/module", { scope: "module", allowUnused: false }],
  ["security", "fixtures/delta/removed-caller/head", null],
];

for (const [command, relative, options] of scenarios) {
  const payload = { root: relative, config: {} };
  if (options !== null) payload.options = options;
  await assertByteIdentical(command, command, payload);
}

// The unified cleanup projection is the input every deletion decision shares.
try {
  const analyzed = await request(
    "analyze",
    { root: "fixtures/health/basic", config: {} },
    1,
    "cleanup-analyze",
  );
  const options = {
    includeKinds: [],
    excludeKinds: [],
    requireRemovalAssertion: true,
    guardAndGo: true,
    duplicates: false,
    dependencies: [],
    coverage: [],
    typeAware: [],
  };
  await assertByteIdentical("cleanup", "cleanup", { snapshot: analyzed.snapshot, options });
} catch (error) {
  failures.push(`cleanup: ${error instanceof Error ? error.message : String(error)}`);
}

rmSync(cacheRoot, { recursive: true, force: true });
if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  console.error(`FAIL: ${failures.length} determinism assertion(s)`);
  process.exit(1);
}
console.log(
  `OK: ${scenarios.length + 1} analyses × ${RUNS.length} fresh-cache runs (threads ${[...new Set(RUNS.map(([threads]) => threads))].join("/")}) are byte-identical`,
);
