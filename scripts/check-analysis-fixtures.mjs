#!/usr/bin/env node
/**
 * Analysis fixture gate.
 *
 * Runs the small scenario repositories under fixtures/health,
 * fixtures/architecture, fixtures/flags, and fixtures/styling against a clean
 * cache and asserts the documented report shape. These fixtures pin the rules
 * that are easy to regress: complexity counts, cycle merging, zone violations,
 * flag retirement reasons, dynamic-access blocking, and CSS deletion spans.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

function request(command, payload) {
  return engineRequest(engine, command, payload);
}

function valueAt(report, path) {
  let value = report;
  for (const segment of path.split(".")) {
    if (value === null || typeof value !== "object") return undefined;
    value = value[segment];
  }
  return value;
}

function sorted(values) {
  return [...values].sort();
}

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

const failures = [];
let checked = 0;
const cacheRoot = mkdtempSync(join(tmpdir(), "shrike-analysis-fixtures-"));

for (const fixture of ["health", "architecture", "flags", "styling"]) {
  const directory = join(root, "fixtures", fixture);
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  for (const scenario of manifest.scenarios) {
    checked += 1;
    let report;
    try {
      report = await request(manifest.command, {
        root: join(directory, scenario.path ?? scenario.id),
        config: scenario.config ?? {},
        cacheDir: join(cacheRoot, fixture, scenario.id),
        options: scenario.options ?? {},
      });
    } catch (error) {
      failures.push(
        `${fixture}/${scenario.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    const expect = scenario.expect ?? {};
    for (const [path, expected] of Object.entries(expect)) {
      if (path === "diagnostics") {
        const actual = sorted(new Set(report.diagnostics.map((item) => item.code)));
        if (!same(actual, sorted(expected))) {
          failures.push(`${fixture}/${scenario.id}: diagnostics ${actual.join(",")} !== ${sorted(expected).join(",")}`);
        }
        continue;
      }
      if (path === "flags") {
        const actual = sorted(report.flags.map((flag) => flag.name));
        if (!same(actual, sorted(expected))) {
          failures.push(`${fixture}/${scenario.id}: flags ${actual.join(",")} !== ${sorted(expected).join(",")}`);
        }
        continue;
      }
      if (path === "retirement") {
        for (const [name, reasons] of Object.entries(expected)) {
          const flag = report.flags.find((item) => item.name === name);
          const actual = flag?.retirement ?? [];
          if (!same(actual, reasons)) {
            failures.push(`${fixture}/${scenario.id}: retirement ${name} ${actual.join(",")} !== ${reasons.join(",")}`);
          }
        }
        continue;
      }
      if (path === "branchCounts") {
        for (const [name, count] of Object.entries(expected)) {
          const flag = report.flags.find((item) => item.name === name);
          const actual = flag?.branches?.length ?? 0;
          if (actual !== count) {
            failures.push(`${fixture}/${scenario.id}: branches ${name} ${actual} !== ${count}`);
          }
        }
        continue;
      }
      if (path === "cycles") {
        const actual = report.cycles.map((cycle) => cycle.files);
        const normalize = (values) => values.map((files) => sorted(files)).sort((left, right) => left.join().localeCompare(right.join()));
        if (!same(normalize(actual), normalize(expected))) {
          failures.push(`${fixture}/${scenario.id}: cycles ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
        }
        continue;
      }
      if (path === "violations") {
        const actual = sorted(report.violations.map((item) => `${item.sourceZone}->${item.targetZone}:${item.rule}`));
        if (!same(actual, sorted(expected))) {
          failures.push(`${fixture}/${scenario.id}: violations ${actual.join(",")} !== ${sorted(expected).join(",")}`);
        }
        continue;
      }
      if (path === "unusedClasses") {
        const actual = sorted(report.unusedClasses.map((item) => item.name));
        if (!same(actual, sorted(expected))) {
          failures.push(`${fixture}/${scenario.id}: unusedClasses ${actual.join(",")} !== ${sorted(expected).join(",")}`);
        }
        continue;
      }
      if (path === "unusedKeyframes" || path === "unusedFontFaces" || path === "unusedTokens") {
        const actual = sorted(report[path].map((item) => item.name));
        if (!same(actual, sorted(expected))) {
          failures.push(`${fixture}/${scenario.id}: ${path} ${actual.join(",")} !== ${sorted(expected).join(",")}`);
        }
        continue;
      }
      if (path === "brokenReferences") {
        const actual = sorted(report.brokenReferences.map((item) => item.name));
        if (!same(actual, sorted(expected))) {
          failures.push(`${fixture}/${scenario.id}: brokenReferences ${actual.join(",")} !== ${sorted(expected).join(",")}`);
        }
        continue;
      }
      if (path === "deletable" || path === "reasons") {
        for (const [name, value] of Object.entries(expected)) {
          const item = report.unusedClasses.find((entry) => entry.name === name);
          const actual = path === "deletable" ? item?.deletable : item?.reason;
          if (actual !== value) {
            failures.push(`${fixture}/${scenario.id}: ${path}.${name} ${String(actual)} !== ${String(value)}`);
          }
        }
        continue;
      }
      if (path === "itemDeletable" || path === "itemReasons") {
        const items = [
          ...report.unusedKeyframes,
          ...report.unusedFontFaces,
          ...report.unusedTokens,
        ];
        for (const [name, value] of Object.entries(expected)) {
          const item = items.find((entry) => entry.name === name);
          const actual = path === "itemDeletable" ? item?.deletable : item?.reason;
          if (actual !== value) {
            failures.push(`${fixture}/${scenario.id}: ${path}.${name} ${String(actual)} !== ${String(value)}`);
          }
        }
        continue;
      }
      if (path === "functions") {
        const actual = sorted(report.functions.map((item) => item.symbol));
        if (!same(actual, sorted(expected))) {
          failures.push(`${fixture}/${scenario.id}: functions ${actual.join(",")} !== ${sorted(expected).join(",")}`);
        }
        continue;
      }
      const actual = valueAt(report, path);
      if (!same(actual, expected)) {
        failures.push(`${fixture}/${scenario.id}: ${path} ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
      }
    }
    if (JSON.stringify(report).includes(root)) {
      failures.push(`${fixture}/${scenario.id}: report leaks an absolute path`);
    }
  }
}

rmSync(cacheRoot, { recursive: true, force: true });
if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  console.error(`FAIL: ${failures.length} analysis fixture assertion(s)`);
  process.exit(1);
}
console.log(`OK: ${checked} analysis fixtures`);
