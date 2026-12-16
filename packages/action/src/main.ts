#!/usr/bin/env node
/**
 * GitHub Action entry point.
 *
 * Delta mode is read-only and uploads the JSON artifact. Report mode emits
 * SARIF for code scanning. Prune mode drives the full verified deletion flow
 * on the checked-out branch. All modes are thin wrappers over the CLI; the
 * Action never re-implements analysis.
 */
import { baseRef, input } from "./inputs.ts";
import { runDelta } from "./delta.ts";
import { runPrune } from "./prune.ts";
import { runReport } from "./report.ts";

async function run(): Promise<number> {
  const root = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const configuredBase = input("base");
  const base = baseRef(configuredBase);
  const mode = input("mode", "delta");
  const maxItems = Number(input("max-items", "0"));
  const failOn = input("fail-on", "never");
  const token = input("token");
  if (mode !== "delta" && mode !== "prune" && mode !== "report") {
    process.stderr.write(`shrike: unknown mode ${mode}; expected delta, prune, or report\n`);
    return 2;
  }
  if (mode !== "prune" && failOn !== "newly-dead" && failOn !== "never") {
    process.stderr.write(`shrike: unknown fail-on ${failOn}; expected newly-dead or never\n`);
    return 2;
  }
  try {
    if (mode === "prune") return runPrune(root, base, token);
    if (mode === "report") return await runReport(root, base, configuredBase, failOn, token);
    return await runDelta(root, base, maxItems, failOn, token);
  } catch (error) {
    process.stderr.write(`shrike: ${error instanceof Error ? error.message : String(error)}\n`);
    return 4;
  }
}

run().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`shrike: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(4);
  },
);
