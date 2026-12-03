import { existsSync } from "node:fs";

import { booleanFlag, rejectUnknownFlags, stringFlag, type ParsedArgs } from "../args.ts";
import { loadConfig } from "../config.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { writeHuman, writeJson } from "../output.ts";
import { resolveInside } from "../recovery.ts";
import { buildCleanupReport } from "./report.ts";

const BASELINE_FLAGS = ["json", "help", "output", "base", "allow-dirty", "verbose", "quiet", "no-tui", "width"];

export async function baselineCommand(root: string, args: ParsedArgs): Promise<number> {
  const action = args.positionals[0];
  if (action !== "save" && action !== "prune") {
    throw new UsageError("usage: shrike baseline save|prune [--output FILE]");
  }
  rejectUnknownFlags(args, BASELINE_FLAGS);
  const config = await loadConfig(root);
  const path = resolveInside(
    root,
    stringFlag(args, "output") ?? config.suppressions.baseline ?? ".shrike/baseline.json",
  );
  const reportArgs: ParsedArgs = {
    positionals: [],
    values: new Map(args.values),
    repeated: args.repeated,
  };
  reportArgs.values.set("cleanup", true);
  reportArgs.values.delete("baseline");
  const report = await buildCleanupReport(root, reportArgs);
  if (!report.candidates) {
    throw new UsageError("could not build cleanup candidates for the baseline");
  }
  const { loadCleanupBaseline, writeCleanupBaseline, writeBaselineEntries } = await import("../cleanup-baseline.ts");
  if (action === "save") {
    const baseline = writeCleanupBaseline(path, report.candidates, {
      candidates: report.candidates.length,
      removableFiles: report.summary.removableFiles,
      removableSymbols: report.summary.removableSymbols,
      removableLines: report.summary.removableLines,
      deadWeightBasisPoints: report.summary.deadWeightBasisPoints,
    });
    if (booleanFlag(args, "json")) writeJson({ path, candidates: baseline.candidates.length });
    else writeHuman(`wrote ${baseline.candidates.length} candidate(s) to ${path}`);
    return ExitCode.OK;
  }
  if (!existsSync(path)) {
    throw new UsageError(`baseline does not exist: ${path}`);
  }
  const baseline = loadCleanupBaseline(path);
  const current = new Set(report.candidates.map((candidate) => candidate.id));
  const kept = baseline.candidates.filter((entry) => current.has(entry.id));
  // A pruned baseline keeps only IDs that still exist. Its old summary would
  // describe candidates that were just removed, so the next growth check falls
  // back to comparing IDs: any candidate outside the pruned set is new.
  writeBaselineEntries(path, kept);
  if (booleanFlag(args, "json")) {
    writeJson({ path, kept: kept.length, removed: baseline.candidates.length - kept.length });
  } else {
    writeHuman(`pruned ${baseline.candidates.length - kept.length} stale candidate(s); ${kept.length} remain in ${path}`);
  }
  return ExitCode.OK;
}
