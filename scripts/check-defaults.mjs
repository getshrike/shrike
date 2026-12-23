#!/usr/bin/env node
/** Fail on drift between config-schema defaults and the host's default tables. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { DEFAULT_CONFIG, engineConfig } from "../packages/cli/src/config.ts";
import { DEFAULT_CLEANUP_OPTIONS } from "../packages/cli/src/cleanup.ts";

const root = resolve(new URL("..", import.meta.url).pathname);
const schema = JSON.parse(readFileSync(join(root, "schemas", "config.schema.json"), "utf8"));
const failures = [];

const analysisKeys = [
  "include", "ignore", "tsconfig", "entryPolicy", "testEntries", "includeGenerated",
  "clientBoundaryPolicy", "serverActionPolicy", "publicApi", "generated", "dynamicTargets", "batchPolicy",
  "entryAdapters", "componentProps",
];
const schemaDefault = (key) => {
  const property = schema.properties[key];
  if (property.default !== undefined) return property.default;
  const ref = property.$ref?.split("/").at(-1);
  const definition = schema.$defs[ref];
  if (!definition) return undefined;
  return Object.fromEntries(
    Object.entries(definition.properties)
      .filter(([, value]) => value.default !== undefined)
      .map(([name, value]) => [name, value.default]),
  );
};

const projected = engineConfig(DEFAULT_CONFIG);
for (const key of analysisKeys) {
  try {
    assert.deepEqual(projected[key], schemaDefault(key));
  } catch {
    failures.push(`config.${key}: DEFAULT_CONFIG differs from the schema default`);
  }
}

const cleanupDefaults = schema.$defs.cleanup.properties;
for (const key of ["includeKinds", "excludeKinds", "requireRemovalAssertion", "guardAndGo"]) {
  for (const [table, value] of [
    ["DEFAULT_CONFIG.cleanup", DEFAULT_CONFIG.cleanup[key]],
    ["DEFAULT_CLEANUP_OPTIONS", DEFAULT_CLEANUP_OPTIONS[key]],
  ]) {
    try {
      assert.deepEqual(value, cleanupDefaults[key].default);
    } catch {
      failures.push(`${table}.${key}: differs from the schema default`);
    }
  }
}
// The host deliberately leaves the threshold unset so the engine's `None`
// (no threshold) preserves today's CLI behaviour. Pin that exception here.
if (DEFAULT_CLEANUP_OPTIONS.confidenceThreshold !== undefined) {
  failures.push("DEFAULT_CLEANUP_OPTIONS.confidenceThreshold: must stay unset for CLI parity");
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log(`OK: schema and host agree on ${analysisKeys.length} config defaults and cleanup defaults`);
