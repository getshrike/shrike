import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { booleanFlag, rejectUnknownFlags, stringFlag, type ParsedArgs } from "../args.ts";
import { loadConfig } from "../config.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { writeHuman, writeJson } from "../output.ts";
import { analyze } from "../session.ts";
import { stableStringify } from "@shrike/receipts";
import type { CoverageReport } from "@shrike/coverage";

/**
 * `shrike coverage` normalizes Istanbul, V8, or simple JSON coverage and joins
 * it to snapshot symbols. Coverage never creates a candidate; it only adds
 * liveness evidence that the cleanup projection consumes.
 */
export async function coverageCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["json", "help", "runtime", "tests", "write"]);
  const config = await loadConfig(root);
  const runtime = stringFlag(args, "runtime") ?? config.analysis.coverage.runtime;
  const tests = stringFlag(args, "tests") ?? config.analysis.coverage.tests;
  const input = runtime ?? tests;
  if (!input) {
    throw new UsageError("coverage requires --runtime <path> or --tests <path>");
  }
  const snapshot = await analyze(root, config);
  let report: CoverageReport;
  try {
    const { analyzeCoverage } = await import("@shrike/coverage");
    report = analyzeCoverage(root, snapshot, { path: input });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
      throw new UsageError("coverage_unavailable: install @shrike/coverage to ingest coverage");
    }
    throw error;
  }
  const write = stringFlag(args, "write");
  if (write) {
    const path = resolve(root, write);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${stableStringify(report, 2)}\n`, "utf8");
  }
  if (booleanFlag(args, "json")) {
    writeJson(report);
  } else {
    writeHuman(
      `coverage ${report.format}: ${report.summary.covered} covered, ` +
        `${report.summary.uncovered} uncovered, ${report.summary.partial} partial, ` +
        `${report.summary.unknown} unknown (${report.inputHash})`,
    );
    for (const record of report.records) {
      if (record.status === "covered") continue;
      writeHuman(`  ${record.status.padEnd(9)} ${record.symbol}`);
    }
    for (const advisory of report.advisories) {
      writeHuman(`  cold-code ${advisory.symbol}`);
    }
  }
  return ExitCode.OK;
}
