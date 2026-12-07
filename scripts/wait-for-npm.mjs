#!/usr/bin/env node
/** Wait until a published version is visible in the npm registry. */
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    package: { type: "string" },
    version: { type: "string" },
    attempts: { type: "string", default: "30" },
    delay: { type: "string", default: "20000" },
    npm: { type: "string", default: "npm" },
  },
});

const attempts = Number(values.attempts);
const delay = Number(values.delay);
if (
  !values.package ||
  !values.version ||
  !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(values.version) ||
  !Number.isInteger(attempts) ||
  attempts < 1 ||
  !Number.isInteger(delay) ||
  delay < 0
) {
  console.error(
    "usage: node scripts/wait-for-npm.mjs --package <name> --version <semver> [--attempts N] [--delay MS] [--npm PATH]",
  );
  process.exit(1);
}

const specifier = `${values.package}@${values.version}`;
for (let attempt = 1; attempt <= attempts; attempt += 1) {
  const result = spawnSync(values.npm, ["view", specifier, "version"], { stdio: "ignore" });
  if (result.status === 0) {
    console.log(`OK: ${specifier} is visible after ${attempt} attempt(s)`);
    process.exit(0);
  }
  if (attempt < attempts && delay > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  }
}
console.error(`FAIL wait-for-npm: ${specifier} did not reach the registry within ${attempts} attempt(s)`);
process.exit(1);
