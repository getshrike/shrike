import { booleanFlag, rejectUnknownFlags, stringFlag, type ParsedArgs } from "../args.ts";
import { cacheDirectory, loadConfig } from "../config.ts";
import { ExitCode } from "../errors.ts";
import { writeHuman, writeJson } from "../output.ts";
import { analyze } from "../session.ts";
import type { TypeAwareReport } from "@shrike/type-aware";
import type { Snapshot } from "../cli-types.ts";

export function typeAwareInputs(snapshot: Snapshot): Array<{ candidate: string; file: string; name: string; byteOffset?: number }> {
  const spans = new Map<string, number>();
  for (const symbol of snapshot.symbols) {
    if (Number.isInteger(symbol.span?.start) && symbol.span.start >= 0) spans.set(symbol.key, symbol.span.start);
  }
  const keys = new Set<string>(snapshot.candidates ?? []);
  for (const file of snapshot.unusedFiles ?? []) {
    for (const symbol of snapshot.symbols) {
      if (symbol.file === file) keys.add(symbol.key);
    }
  }
  return [...keys].sort().map((candidate) => {
    const hash = candidate.indexOf("#");
    const byteOffset = spans.get(candidate);
    return {
      candidate,
      file: hash === -1 ? candidate : candidate.slice(0, hash),
      name: hash === -1 ? "" : candidate.slice(hash + 1),
      ...(byteOffset === undefined ? {} : { byteOffset }),
    };
  });
}

export async function runTypeAware(
  root: string,
  snapshot: Snapshot,
  options: { tsconfig?: string | null; timeoutMs?: number; cacheDir?: string | null } = {},
): Promise<TypeAwareReport> {
  const { analyzeTypeAware } = await import("@shrike/type-aware");
  return analyzeTypeAware(root, snapshot, typeAwareInputs(snapshot), options);
}

/** `shrike type-aware` is optional: a missing package reports a diagnostic. */
export async function typeAwareCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["json", "help", "tsconfig", "timeout", "cache-dir"]);
  const config = await loadConfig(root);
  const snapshot = await analyze(root, config);
  const timeoutRaw = stringFlag(args, "timeout");
  const timeoutMs = timeoutRaw === undefined ? config.analysis.typeAware.timeoutMs : Number.parseInt(timeoutRaw, 10);
  let report: TypeAwareReport;
  try {
    report = await runTypeAware(root, snapshot, {
      tsconfig: stringFlag(args, "tsconfig") ?? config.analysis.typeAware.tsconfig,
      timeoutMs,
      cacheDir: stringFlag(args, "cache-dir") ?? cacheDirectory(root, config),
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "typescript_unavailable") {
      const message =
        "typescript_unavailable: install typescript in the analyzed project to enable type-aware confirmation";
      if (booleanFlag(args, "json")) writeJson({ schemaVersion: "1.0", unavailable: "typescript_unavailable", message });
      else writeHuman(message);
      return ExitCode.OK;
    }
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
      const message =
        "type_aware_unavailable: type-aware could not be loaded; reinstall Shrike or check the CLI bundle";
      if (booleanFlag(args, "json")) writeJson({ schemaVersion: "1.0", unavailable: "type_aware_unavailable", message });
      else writeHuman(message);
      return ExitCode.OK;
    }
    throw error;
  }
  if (booleanFlag(args, "json")) writeJson(report);
  else {
    writeHuman(
      `type-aware ${report.tsVersion}: ${report.summary.confirmedDead} dead, ` +
        `${report.summary.confirmedLive} live, ${report.summary.unknown} unknown`,
    );
    for (const record of report.candidates) {
      if (record.status === "confirmed-dead") continue;
      writeHuman(`  ${record.status.padEnd(14)} ${record.candidate}  ${record.reason}`);
    }
  }
  return ExitCode.OK;
}
