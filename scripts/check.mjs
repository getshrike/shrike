#!/usr/bin/env node
/** Repository check: schemas, fixtures, analysis gates, corpus, and end-to-end flows. */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const steps = [
  ["rust-modules", ["scripts/check-rust-modules.mjs"]],
  ["stdout-boundary", ["scripts/check-stdout.mjs"]],
  ["site-cta", ["scripts/check-site-cta.mjs"]],
  ["readme-tagline", ["scripts/check-readme-tagline.mjs"]],
  ["invariants", ["scripts/check-invariants.mjs"]],
  ["version-sync", ["scripts/check-version-sync.mjs"]],
  ["regressions", ["scripts/check-regressions.mjs"]],
  ["defaults", ["scripts/check-defaults.mjs"]],
  ["schemas", ["scripts/check-schemas.mjs"]],
  ["schema-instances", ["scripts/validate-instances.mjs"]],
  ["receipts", ["scripts/check-receipts.mjs"]],
  ["skills", ["scripts/check-skills.mjs"]],
  ["package", ["scripts/check-package.mjs"]],
  ["corpus", ["scripts/check-corpus.mjs"]],
  ["parser-oracle", ["scripts/check-parser-oracle.mjs"]],
  ["fixtures", ["scripts/run-fixtures.mjs", "--engine"]],
  ["duplication", ["scripts/check-duplication.mjs"]],
  ["analysis-fixtures", ["scripts/check-analysis-fixtures.mjs"]],
  ["cleanup-fixtures", ["scripts/check-cleanup-fixtures.mjs"]],
  ["fixture-expected", ["scripts/check-fixture-expected.mjs"]],
  ["verify-fixtures", ["scripts/verify-fixtures.mjs"]],
  ["benchmark", ["benchmarks/verify.mjs"]],
  ["determinism", ["scripts/check-determinism.mjs"]],
  ["corpus-engine", ["scripts/corpus-runner.mjs"]],
  ["metamorphic", ["scripts/check-metamorphic.mjs"]],
  ["prune-e2e", ["scripts/e2e-prune.mjs"]],
  ["clean-all-e2e", ["scripts/e2e-clean-all.mjs"]],
  ["deps-e2e", ["scripts/e2e-deps.mjs"]],
  ["move-deps-e2e", ["scripts/e2e-move-deps.mjs"]],
  ["members-e2e", ["scripts/e2e-members.mjs"]],
  ["css-e2e", ["scripts/e2e-css.mjs"]],
  ["flags-e2e", ["scripts/e2e-flags.mjs"]],
  ["branches-e2e", ["scripts/e2e-branches.mjs"]],
  ["surface-e2e", ["scripts/e2e-surface.mjs"]],
  ["dupes-merge-e2e", ["scripts/e2e-dupes-merge.mjs"]],
  ["session-e2e", ["scripts/e2e-session.mjs"]],
];
let failed = false;
for (const [name, args] of steps) {
  if (name.includes("engine") && !existsSync(join(root, "target", "debug", "shrike-engine"))) {
    console.log(`SKIP ${name}: build shrike-engine first`);
    continue;
  }
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (result.status === 4) {
    console.log(`SKIP ${name}: prerequisite missing`);
    continue;
  }
  if (result.status !== 0) failed = true;
}
process.exit(failed ? 1 : 0);
