import { booleanFlag, rejectUnknownFlags, type ParsedArgs } from "../args.ts";
import { cacheDirectory, engineConfig, loadConfig } from "../config.ts";
import { requestEngine } from "../engine.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { writeHuman, writeJson } from "../output.ts";
import { analyzePair } from "../session.ts";
import type { ArchitectureReport, GuardReport } from "../cli-types.ts";

/**
 * `shrike guard --base <ref>` reports Guard-and-Go: code that became dead but
 * was retained behind a guard. `shrike guard <file>` is the pre-change check:
 * it reports cycles and boundary violations that currently involve the file.
 * Neither mode deletes anything.
 */
export async function guardCommand(root: string, args: ParsedArgs): Promise<number> {
  const target = args.positionals[0];
  if (target && !args.values.has("base")) {
    rejectUnknownFlags(args, ["json", "help"]);
    if (args.positionals.length > 1) {
      throw new UsageError(`unexpected argument: ${args.positionals[1]}`);
    }
    const config = await loadConfig(root);
    const report = await requestEngine<ArchitectureReport>("arch", {
      root,
      config: engineConfig(config),
      cacheDir: cacheDirectory(root, config),
      options: {
        preset: config.analysis.architecture.preset,
        zones: config.analysis.architecture.zones,
        policies: config.analysis.architecture.policies,
      },
    });
    const cycles = report.cycles.filter((cycle) => cycle.files.includes(target));
    const violations = report.violations.filter(
      (violation) => violation.sourceFile === target || violation.targetFile === target,
    );
    const result = {
      schemaVersion: "1.0",
      file: target,
      cycles,
      violations,
      summary: { cycles: cycles.length, violations: violations.length },
    };
    if (booleanFlag(args, "json")) writeJson(result);
    else if (cycles.length === 0 && violations.length === 0) {
      writeHuman(`guard: ${target} introduces no cycle or boundary violation`);
    } else {
      for (const cycle of cycles) {
        writeHuman(`${cycle.id}  ${cycle.size} symbol(s)  ${cycle.files.join(", ")}`);
      }
      for (const violation of violations) {
        writeHuman(
          `${violation.sourceFile} -> ${violation.targetFile}  ` +
            `${violation.sourceZone} -> ${violation.targetZone}  (${violation.rule})`,
        );
      }
    }
    return cycles.length > 0 || violations.length > 0 ? ExitCode.FINDINGS : ExitCode.OK;
  }

  const pair = await analyzePair(root, args);
  try {
    const report = await requestEngine<GuardReport>("guard", {
      baseRoot: pair.baseDirectory,
      headRoot: root,
      baseSnapshot: pair.base,
      headSnapshot: pair.head,
    });
    if (booleanFlag(args, "json")) writeJson(report);
    else if (report.findings.length === 0) {
      writeHuman(`guard: no Guard-and-Go findings (${report.summary.suppressed} suppressed)`);
    } else {
      for (const finding of report.findings) {
        writeHuman(
          `${finding.file}:${finding.span.line}: ${finding.details.symbol} ` +
            `retained ${finding.details.retainedLines} line(s) behind \`${finding.details.headGuard}\``,
        );
        if (finding.details.baseWitness.length > 0) {
          writeHuman(`  last witness: ${finding.details.baseWitness.join(" -> ")}`);
        }
      }
      writeHuman(`${report.summary.findings} Guard-and-Go finding(s)`);
    }
    return report.findings.length > 0 ? ExitCode.FINDINGS : ExitCode.OK;
  } finally {
    pair.cleanup();
  }
}
