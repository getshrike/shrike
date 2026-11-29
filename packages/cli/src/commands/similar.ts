import { join } from "node:path";

import {
  booleanFlag, integerFlag, numberFlag, rejectUnknownFlags, stringFlag, type ParsedArgs,
} from "../args.ts";
import { loadConfig } from "../config.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { writeHuman, writeJson } from "../output.ts";
import { analyze } from "../session.ts";

export async function similarCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "help", "model", "threshold", "max-candidates", "command", "cache-dir", "no-cache",
  ]);
  if (args.positionals.length > 0) {
    throw new UsageError(`unexpected argument: ${args.positionals[0]}`);
  }
  const config = await loadConfig(root);
  const snapshot = await analyze(root, config);
  const threshold = numberFlag(args, "threshold");
  const maxCandidates = integerFlag(args, "max-candidates");
  const model = stringFlag(args, "model");
  const command = stringFlag(args, "command");
  const cacheDir = booleanFlag(args, "no-cache")
    ? null
    : stringFlag(args, "cache-dir") ?? `${config.cacheDir}/similar`;
  try {
    const { analyzeSimilar } = await import("@shrike/similar");
    const report = await analyzeSimilar(root, snapshot, {
      model,
      threshold,
      maxCandidates,
      command,
      cacheDir: cacheDir === null ? null : join(root, cacheDir),
    });
    if (booleanFlag(args, "json")) writeJson(report);
    else {
      writeHuman(`${report.candidates.length} similar pair(s) at threshold ${report.threshold} (${report.model})`);
      for (const candidate of report.candidates) {
        writeHuman(`  ${candidate.score.toFixed(3)}  ${candidate.a}  ~  ${candidate.b}`);
      }
      for (const diagnostic of report.diagnostics) {
        writeHuman(`note: ${diagnostic.code}: ${diagnostic.message}`);
      }
    }
    return ExitCode.OK;
  } catch (error) {
    if (error instanceof Error && error.name === "SimilarUnavailableError") {
      if (booleanFlag(args, "json")) writeJson({ status: "similar_unavailable", message: error.message });
      else writeHuman(`similar_unavailable: ${error.message}`);
      return ExitCode.OK;
    }
    throw error;
  }
}
