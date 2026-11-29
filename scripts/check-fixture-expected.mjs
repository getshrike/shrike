#!/usr/bin/env node
/**
 * Fixture expected-output contract.
 *
 * Analysis fixture manifests carry scenario options and expectations together.
 * This gate projects the expectation half into `expected.json` so each fixture
 * has the deterministic expected-output file required by the testing plan.
 * Run with `--write` after editing a manifest.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const fixtures = [
  "duplication",
  "health",
  "architecture",
  "styling",
  "flags",
  "coverage",
  "guard",
  "cleanup",
];
const write = process.argv.includes("--write");
const failures = [];

for (const name of fixtures) {
  const directory = join(root, "fixtures", name);
  const manifestPath = join(directory, "manifest.json");
  const expectedPath = join(directory, "expected.json");
  if (!existsSync(manifestPath)) {
    failures.push(`${name}: missing manifest.json`);
    continue;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const scenarios = Array.isArray(manifest.scenarios) ? manifest.scenarios : [];
  const expected = {
    schemaVersion: "1.0",
    command: manifest.command ?? "dupes",
    scenarios: [...scenarios]
      .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
      .map((scenario) => ({ id: scenario.id, expect: scenario.expect ?? null })),
  };
  const serialized = `${JSON.stringify(expected, null, 2)}\n`;
  if (write) {
    writeFileSync(expectedPath, serialized, "utf8");
    continue;
  }
  if (!existsSync(expectedPath)) {
    failures.push(`${name}: missing expected.json; run with --write`);
    continue;
  }
  if (readFileSync(expectedPath, "utf8") !== serialized) {
    failures.push(`${name}: expected.json is out of sync with manifest.json; run with --write`);
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
if (write) {
  console.log(`OK: wrote expected.json for ${fixtures.length} fixtures`);
} else {
  console.log(`OK: ${fixtures.length} fixture expected.json contracts`);
}
