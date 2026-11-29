#!/usr/bin/env node
/**
 * Differential duplication check against jscpd.
 *
 * Shrike and jscpd use different token rules, so this fixture pins the
 * classification rather than assuming the tools must agree everywhere:
 *
 *   pairs       both tools report the same unordered file pair
 *   shrikeOnly  Shrike reports the pair and jscpd does not
 *   jscpdOnly   jscpd reports the pair and Shrike does not
 *
 * A change in any bucket fails CI. Disagreements are documented in
 * `expected.json`, not silently "fixed" to match the other tool.
 *
 * Usage:
 *   node scripts/differential-dupes.mjs [--fixture fixtures/duplication-differential] [--update]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const args = process.argv.slice(2);
const fixtureIndex = args.indexOf("--fixture");
const fixture = resolve(
  root,
  fixtureIndex >= 0 && args[fixtureIndex + 1]
    ? args[fixtureIndex + 1]
    : "fixtures/duplication-differential",
);
const update = args.includes("--update");
const engine = process.env.SHRIKE_ENGINE ?? join(root, "target", "debug", "shrike-engine");
const JSCPD_VERSION = "4.0.5";
const MIN_TOKENS = "20";
const MIN_LINES = "3";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

function run(command, commandArgs, options = {}) {
  return spawnSync(command, commandArgs, {
    cwd: fixture,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 300_000,
    ...options,
  });
}

function parseJson(text, label) {
  const start = text.indexOf("{");
  if (start < 0) fail(`${label} produced no JSON`);
  try {
    return JSON.parse(text.slice(start));
  } catch (error) {
    fail(`${label} produced invalid JSON: ${error.message}`);
  }
}

function normalize(path) {
  const absolute = path.startsWith("/") ? path : resolve(fixture, path);
  return relative(fixture, absolute).split("\\").join("/").replace(/^\.\//, "");
}

function pairKey(left, right) {
  const [first, second] = [normalize(left), normalize(right)].sort();
  return `${first}\u0000${second}`;
}

function pairsOf(key) {
  return key.split("\u0000");
}

function combinations(files) {
  const pairs = [];
  const unique = [...new Set(files.map(normalize))].sort();
  for (let left = 0; left < unique.length; left += 1) {
    for (let right = left + 1; right < unique.length; right += 1) {
      pairs.push(pairKey(unique[left], unique[right]));
    }
  }
  return pairs;
}

if (!existsSync(join(fixture, "package.json"))) {
  fail(`no package.json in ${fixture}`);
}
if (!existsSync(engine)) {
  fail(`engine not built at ${engine}`);
}

const shrikeRun = run(
  process.execPath,
  [
    join(root, "packages", "cli", "src", "main.ts"),
    "dupes",
    "--json",
    "--min-tokens",
    MIN_TOKENS,
    "--min-lines",
    MIN_LINES,
  ],
  { env: { ...process.env, SHRIKE_ENGINE: engine } },
);
if (![0, 1].includes(shrikeRun.status)) {
  fail(`Shrike dupes exited ${shrikeRun.status}: ${shrikeRun.stderr.trim()}`);
}
const shrike = parseJson(shrikeRun.stdout, "Shrike dupes");
const shrikePairs = new Set(
  (shrike.cloneGroups ?? []).flatMap((group) =>
    combinations((group.instances ?? []).map((instance) => instance.file)),
  ),
);

const output = mkdtempSync(join(tmpdir(), "shrike-jscpd-"));
let jscpd;
try {
  const jscpdRun = run(npx, [
    "--yes",
    `jscpd@${JSCPD_VERSION}`,
    "--reporters",
    "json",
    "--output",
    output,
    "--min-tokens",
    MIN_TOKENS,
    "--min-lines",
    MIN_LINES,
    "--silent",
  ]);
  if (![0, 1].includes(jscpdRun.status)) {
    fail(`jscpd exited ${jscpdRun.status}: ${jscpdRun.stderr.trim()}`);
  }
  const reportPath = join(output, "jscpd-report.json");
  if (!existsSync(reportPath)) fail("jscpd wrote no JSON report");
  jscpd = JSON.parse(readFileSync(reportPath, "utf8"));
} finally {
  rmSync(output, { recursive: true, force: true });
}

const jscpdPairs = new Set(
  (jscpd.duplicates ?? []).map((duplicate) =>
    pairKey(duplicate.firstFile.name, duplicate.secondFile.name),
  ),
);

const actual = {
  pairs: [...shrikePairs].filter((pair) => jscpdPairs.has(pair)).sort(),
  shrikeOnly: [...shrikePairs].filter((pair) => !jscpdPairs.has(pair)).sort(),
  jscpdOnly: [...jscpdPairs].filter((pair) => !shrikePairs.has(pair)).sort(),
};
for (const key of Object.keys(actual)) {
  actual[key] = actual[key].map((pair) => pairsOf(pair));
}

const expectedPath = join(fixture, "expected.json");
if (update) {
  writeFileSync(expectedPath, `${JSON.stringify(actual, null, 2)}\n`);
  console.log(`updated ${expectedPath}`);
} else {
  if (!existsSync(expectedPath)) fail(`missing ${expectedPath} (run with --update)`);
  const expected = JSON.parse(readFileSync(expectedPath, "utf8"));
  const mismatches = [];
  for (const [key, value] of Object.entries(actual)) {
    const wanted = expected?.[key] ?? [];
    if (JSON.stringify(value) !== JSON.stringify(wanted)) {
      mismatches.push(`${key}: expected ${JSON.stringify(wanted)}, got ${JSON.stringify(value)}`);
    }
  }
  if (mismatches.length > 0) {
    for (const mismatch of mismatches) console.error(`FAIL ${mismatch}`);
    process.exit(1);
  }
}

console.log(`Differential duplication fixture: ${relative(root, fixture)}`);
console.log(`Shrike: ${shrikePairs.size} file pair(s)`);
console.log(`jscpd ${JSCPD_VERSION}: ${jscpdPairs.size} file pair(s)`);
console.log(
  `pairs: agreed=${actual.pairs.length} shrike-only=${actual.shrikeOnly.length} ` +
    `jscpd-only=${actual.jscpdOnly.length}`,
);
console.log("OK: duplication classifications match expected.json");
