import { booleanFlag, rejectUnknownFlags, type ParsedArgs } from "../args.ts";
import { loadConfig } from "../config.ts";
import { analyzeDependencies, loadPackageManifests } from "../dependencies.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { writeHuman, writeJson } from "../output.ts";
import { analyze } from "../session.ts";
import { projectCleanup, cleanupOptionsFromConfig, dependencyCandidates } from "../cleanup.ts";
import { parseSuppressions, applySuppressions, symbolLineMap } from "../suppressions.ts";

export async function suppressionsCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["json", "help", "check"]);
  if (args.positionals.length > 0) {
    throw new UsageError(`unexpected argument: ${args.positionals[0]}`);
  }
  const config = await loadConfig(root);
  const snapshot = await analyze(root, config);
  const dependencies = analyzeDependencies(
    root,
    snapshot,
    config.ignoreDependencies,
    await loadPackageManifests(root),
  );
  const projection = await projectCleanup(snapshot, {
    ...cleanupOptionsFromConfig(config.cleanup),
    dependencies: dependencyCandidates(dependencies),
  });
  const suppressions = parseSuppressions(root, snapshot.files.map((file) => file.path));
  const applied = applySuppressions(projection, suppressions, symbolLineMap(snapshot.symbols));
  const report = applied.report;
  if (booleanFlag(args, "json")) writeJson(report);
  else {
    writeHuman(
      `${report.summary.total} suppression(s): ${report.summary.matched} matched, ` +
        `${report.summary.stale} stale, ${report.summary.missingReason} without a reason`,
    );
    for (const suppression of report.suppressions) {
      const state = suppression.stale ? "stale" : `${suppression.matched.length} match(es)`;
      const reason = suppression.reason ?? "NO REASON";
      writeHuman(`  ${suppression.file}:${suppression.line}  ${suppression.kinds.join(",")}  ${state}  ${reason}`);
    }
  }
  if (booleanFlag(args, "check") && config.suppressions.requireReason && report.summary.missingReason > 0) {
    return ExitCode.FINDINGS;
  }
  return ExitCode.OK;
}
