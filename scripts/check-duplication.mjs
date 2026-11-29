#!/usr/bin/env node
/**
 * Duplication fixture gate.
 *
 * Runs every scenario in fixtures/duplication/manifest.json against a clean
 * cache and asserts the documented clone-group shape. Scenarios are small on
 * purpose: each one pins a lexer/normalizer/grouping rule that a future change
 * could silently regress.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { engineRequest } from "./lib/engine.mjs";

const root = resolve(new URL("..", import.meta.url).pathname);
const engine = process.env.SHRIKE_ENGINE ?? join(root, "target", "debug", "shrike-engine");
if (!existsSync(engine)) {
  console.error(`SKIP: engine not built at ${engine}`);
  process.exit(4);
}

function request(command, payload) {
  return engineRequest(engine, command, payload);
}

const directory = join(root, "fixtures", "duplication");
const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
const cacheRoot = mkdtempSync(join(tmpdir(), "shrike-dupes-"));
const failures = [];

for (const scenario of manifest.scenarios) {
  const scenarioRoot = join(directory, scenario.id);
  let report;
  try {
    report = await request("dupes", {
      root: scenarioRoot,
      config: scenario.config ?? {},
      cacheDir: join(cacheRoot, scenario.id),
      options: scenario.options ?? {},
    });
  } catch (error) {
    failures.push(`${scenario.id}: ${error instanceof Error ? error.message : String(error)}`);
    continue;
  }

  const expect = scenario.expect;
  const summary = report.summary;
  if (expect.groups !== undefined && summary.groups !== expect.groups) {
    failures.push(`${scenario.id}: groups ${summary.groups} !== ${expect.groups}`);
  }
  if (expect.groupsAtLeast !== undefined && summary.groups < expect.groupsAtLeast) {
    failures.push(`${scenario.id}: groups ${summary.groups} < ${expect.groupsAtLeast}`);
  }
  if (expect.instances !== undefined && summary.instances !== expect.instances) {
    failures.push(`${scenario.id}: instances ${summary.instances} !== ${expect.instances}`);
  }
  if (expect.families !== undefined) {
    const families = new Set(report.cloneGroups.map((group) => group.family));
    if (families.size !== expect.families) {
      failures.push(`${scenario.id}: families ${families.size} !== ${expect.families}`);
    }
  }
  if (expect.files) {
    const files = [...new Set(report.cloneGroups.flatMap((group) =>
      group.instances.map((instance) => instance.file)))].sort();
    const expected = [...expect.files].sort();
    if (JSON.stringify(files) !== JSON.stringify(expected)) {
      failures.push(`${scenario.id}: files ${files.join(",")} !== ${expected.join(",")}`);
    }
  }
  if (expect.diagnostics) {
    const codes = [...new Set(report.diagnostics.map((diagnostic) => diagnostic.code))].sort();
    const expected = [...expect.diagnostics].sort();
    if (JSON.stringify(codes) !== JSON.stringify(expected)) {
      failures.push(`${scenario.id}: diagnostics ${codes.join(",")} !== ${expected.join(",")}`);
    }
  }

  const serialized = JSON.stringify(report);
  if (serialized.includes(root)) failures.push(`${scenario.id}: report leaks an absolute path`);
}

rmSync(cacheRoot, { recursive: true, force: true });
if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  console.error(`FAIL: ${failures.length} duplication fixture assertion(s)`);
  process.exit(1);
}
console.log(`OK: ${manifest.scenarios.length} duplication fixtures`);
