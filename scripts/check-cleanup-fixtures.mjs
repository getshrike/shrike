#!/usr/bin/env node
/**
 * Cleanup fixture gate.
 *
 * Covers the three fixtures that are not a single engine command:
 *
 * - `fixtures/cleanup` projects a real snapshot into the unified candidate
 *   model and pins the candidate IDs' subject, kind, action, and confidence.
 *   Its scenarios include the dead-file cascade and the report-only route
 *   projection.
 * - `fixtures/guard` detects Guard-and-Go across a base/head pair.
 * - `fixtures/coverage` joins Istanbul output to snapshot symbols. Coverage
 *   never creates a candidate; this gate pins the liveness statuses the
 *   projection consumes.
 * - `fixtures/surface` runs the static env, i18n, config, and asset reference
 *   search and proves every result is blocked by the projection.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { engineRequest } from "./lib/engine.mjs";
import { join, resolve } from "node:path";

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

const cacheRoot = mkdtempSync(join(tmpdir(), "shrike-cleanup-fixtures-"));
const failures = [];
let checked = 0;

function request(command, payload) {
  return engineRequest(engine, command, payload);
}

function manifest(directory) {
  return JSON.parse(readFileSync(join(root, directory, "manifest.json"), "utf8"));
}

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function subset(actual, expected) {
  if (typeof expected !== "object" || expected === null) return actual === expected;
  if (typeof actual !== "object" || actual === null) return false;
  return Object.entries(expected).every(([key, value]) => subset(actual[key], value));
}

function fail(fixture, message) {
  failures.push(`${fixture}: ${message}`);
}

function analyze(directory, cacheName) {
  return request("analyze", {
    root: join(root, directory),
    config: {},
    cacheDir: join(cacheRoot, cacheName),
  }).then((result) => result.snapshot);
}

// Unified cleanup projection.
for (const scenario of manifest("fixtures/cleanup").scenarios) {
  checked += 1;
  const label = `cleanup/${scenario.id}`;
  try {
    const snapshot = await analyze(scenario.root, `cleanup-${scenario.id}`);
    const projection = await request("cleanup", {
      snapshot,
      options: scenario.options,
      ...(scenario.options.duplicates ? { root: join(root, scenario.root) } : {}),
    });
    const actual = projection.candidates.map((candidate) => ({
      subject: candidate.subject,
      kind: candidate.kind,
      action: candidate.action,
      confidence: candidate.confidence,
    }));
    if (!same(actual, scenario.expect.candidates)) {
      fail(label, `candidates ${JSON.stringify(actual)} !== ${JSON.stringify(scenario.expect.candidates)}`);
    }
    if (!subset(projection.summary, scenario.expect.summary)) {
      fail(label, `summary ${JSON.stringify(projection.summary)} !== ${JSON.stringify(scenario.expect.summary)}`);
    }
    if (JSON.stringify(projection).includes(root)) {
      fail(label, "projection leaks an absolute path");
    }
  } catch (error) {
    fail(label, error instanceof Error ? error.message : String(error));
  }
}

// Guard-and-Go across a base/head pair.
for (const scenario of manifest("fixtures/guard").scenarios) {
  checked += 1;
  const label = `guard/${scenario.id}`;
  try {
    const baseSnapshot = await analyze(scenario.base, `guard-base-${scenario.id}`);
    const headSnapshot = await analyze(scenario.head, `guard-head-${scenario.id}`);
    const report = await request("guard", {
      baseRoot: join(root, scenario.base),
      headRoot: join(root, scenario.head),
      baseSnapshot,
      headSnapshot,
    });
    const actual = report.findings.map((finding) => ({
      symbol: finding.details.symbol,
      file: finding.file,
      headGuard: finding.details.headGuard,
      retainedLines: finding.details.retainedLines,
      baseWitness: finding.details.baseWitness,
    }));
    if (!same(actual, scenario.expect.findings)) {
      fail(label, `findings ${JSON.stringify(actual)} !== ${JSON.stringify(scenario.expect.findings)}`);
    }
    if (!same(report.summary, scenario.expect.summary)) {
      fail(label, `summary ${JSON.stringify(report.summary)} !== ${JSON.stringify(scenario.expect.summary)}`);
    }
    if (JSON.stringify(report).includes(root)) {
      fail(label, "report leaks an absolute path");
    }
  } catch (error) {
    fail(label, error instanceof Error ? error.message : String(error));
  }
}

// Coverage ingestion against a real snapshot.
const { analyzeCoverage } = await import("../packages/coverage/src/index.ts");
for (const scenario of manifest("fixtures/coverage").scenarios) {
  checked += 1;
  const label = `coverage/${scenario.id}`;
  try {
    const snapshot = await analyze(scenario.root, `coverage-${scenario.id}`);
    const report = analyzeCoverage(join(root, scenario.root), snapshot, {
      path: scenario.input,
    });
    const records = Object.fromEntries(
      report.records.map((record) => [record.symbol, record.status]),
    );
    if (report.format !== scenario.expect.format) {
      fail(label, `format ${report.format} !== ${scenario.expect.format}`);
    }
    if (!same(records, scenario.expect.records)) {
      fail(label, `records ${JSON.stringify(records)} !== ${JSON.stringify(scenario.expect.records)}`);
    }
    if (!same(report.summary, scenario.expect.summary)) {
      fail(label, `summary ${JSON.stringify(report.summary)} !== ${JSON.stringify(scenario.expect.summary)}`);
    }
  } catch (error) {
    fail(label, error instanceof Error ? error.message : String(error));
  }
}

// String-surface reference search. Candidates are report-only: the engine must
// block every one with a policy gap, and a dynamic access must become a
// diagnostic instead of an unchecked key.
const { analyzeSurface } = await import("../packages/surface/src/index.ts");
const surfaceKinds = new Set([
  "unused-env-var",
  "unused-i18n-key",
  "unused-config-key",
  "unused-asset",
]);
for (const scenario of manifest("fixtures/surface").scenarios) {
  checked += 1;
  const label = `surface/${scenario.id}`;
  try {
    const snapshot = await analyze(scenario.root, `surface-${scenario.id}`);
    const report = analyzeSurface(join(root, scenario.root), snapshot, scenario.options);
    if (report.candidates.length !== scenario.expect.candidates.length) {
      fail(
        label,
        `candidate count ${report.candidates.length} !== ${scenario.expect.candidates.length}`,
      );
    } else if (!subset(report.candidates, scenario.expect.candidates)) {
      fail(
        label,
        `candidates ${JSON.stringify(report.candidates)} !== ${JSON.stringify(scenario.expect.candidates)}`,
      );
    }
    if (report.blockers.length !== scenario.expect.blockers.length) {
      fail(
        label,
        `blocker count ${report.blockers.length} !== ${scenario.expect.blockers.length}`,
      );
    } else if (!subset(report.blockers, scenario.expect.blockers)) {
      fail(
        label,
        `blockers ${JSON.stringify(report.blockers)} !== ${JSON.stringify(scenario.expect.blockers)}`,
      );
    }
    if (!subset(report.summary, scenario.expect.summary)) {
      fail(label, `summary ${JSON.stringify(report.summary)} !== ${JSON.stringify(scenario.expect.summary)}`);
    }

    const projection = await request("cleanup", {
      snapshot,
      options: {
        includeKinds: [],
        excludeKinds: [],
        requireRemovalAssertion: true,
        guardAndGo: true,
        surface: report.candidates,
        surfaceDiagnostics: report.blockers.map(
          (blocker) => `${blocker.kind}: ${blocker.file}: ${blocker.reason}`,
        ),
      },
    });
    const projected = projection.candidates.filter((candidate) =>
      surfaceKinds.has(candidate.kind),
    );
    if (projected.length !== report.candidates.length) {
      fail(label, `projection dropped surface candidates: ${projected.length}`);
    }
    for (const candidate of projected) {
      if (candidate.confidence !== "blocked") {
        fail(label, `${candidate.subject} is ${candidate.confidence}, expected blocked`);
      }
      if (!candidate.gaps.some((gap) => gap.kind === "policy")) {
        fail(label, `${candidate.subject} has no policy gap`);
      }
    }
    if (projection.diagnostics.length !== report.blockers.length) {
      fail(
        label,
        `projection diagnostics ${projection.diagnostics.length} !== ${report.blockers.length}`,
      );
    }
  } catch (error) {
    fail(label, error instanceof Error ? error.message : String(error));
  }
}

rmSync(cacheRoot, { recursive: true, force: true });
if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  console.error(`FAIL: ${failures.length} cleanup fixture assertion(s)`);
  process.exit(1);
}
console.log(`OK: ${checked} cleanup, guard, coverage, and surface fixtures`);
