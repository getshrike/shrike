#!/usr/bin/env node
/**
 * Determinism gate for opt-in analyses.
 *
 * Every analysis must return byte-identical JSON for the same input,
 * regardless of Rayon's thread count or a warm cache. Each scenario runs
 * twice in a fresh cache with `RAYON_NUM_THREADS=1` and `=4`, then compares
 * the serialized result.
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

const cacheRoot = mkdtempSync(join(tmpdir(), "shrike-determinism-"));

function request(command, payload, threads, cacheName) {
  return engineRequest(
    engine,
    command,
    { ...payload, cacheDir: join(cacheRoot, cacheName) },
    { env: { RAYON_NUM_THREADS: String(threads) }, id: "determinism" },
  );
}

const scenarios = [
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

const failures = [];
let checked = 0;
for (const [command, relative, options] of scenarios) {
  checked += 1;
  const payload = { root: relative, config: {} };
  if (options !== null) payload.options = options;
  try {
    const single = await request(command, payload, 1, `${command}-1`);
    const parallel = await request(command, payload, 4, `${command}-4`);
    const left = JSON.stringify(single);
    const right = JSON.stringify(parallel);
    if (left !== right) {
      failures.push(`${command}: thread-count output differs (${left.length} vs ${right.length} bytes)`);
    }
    if (left.includes(root)) failures.push(`${command}: result leaks an absolute path`);
  } catch (error) {
    failures.push(`${command}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// The unified cleanup projection is the input every deletion decision shares.
checked += 1;
try {
  const analyzed = await request("analyze", { root: "fixtures/health/basic", config: {} }, 1, "analyze");
  const snapshot = analyzed.snapshot;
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
  const single = await request("cleanup", { snapshot, options }, 1, "cleanup-1");
  const parallel = await request("cleanup", { snapshot, options }, 4, "cleanup-4");
  if (JSON.stringify(single) !== JSON.stringify(parallel)) {
    failures.push("cleanup: thread-count output differs");
  }
} catch (error) {
  failures.push(`cleanup: ${error instanceof Error ? error.message : String(error)}`);
}

rmSync(cacheRoot, { recursive: true, force: true });
if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  console.error(`FAIL: ${failures.length} determinism assertion(s)`);
  process.exit(1);
}
console.log(`OK: ${checked} analyses are byte-identical across thread counts`);
