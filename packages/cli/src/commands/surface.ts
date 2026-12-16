import { existsSync } from "node:fs";
import { join, relative } from "node:path";

import { analyzeSurface, type SurfaceOptions } from "@shrike/surface";
import {
  booleanFlag, hasFlag, rejectUnknownFlags, stringFlag, type ParsedArgs,
} from "../args.ts";
import { cacheDirectory, loadConfig, type VerificationTier } from "../config.ts";
import { surfaceOptionsFor } from "../cleanup.ts";
import { CliError, ExitCode, UsageError } from "../errors.ts";
import { headCommit, isDirty } from "../git.ts";
import { analyze } from "../session.ts";
import { formatCount, writeHuman, writeJson } from "../output.ts";
import { compareText, orderedChecks, parseTier, runCurrentStateAction } from "../receipts.ts";
import { detectRepositoryChecks, type PlannedSpan } from "@shrike/verifier";
import {
  applySurfaceRemovals, plannedSurfaceSpans, surfaceRemovals,
  type SurfaceRemoval,
} from "../surface-removal.ts";


function plannedSpans(removals: readonly SurfaceRemoval[]): PlannedSpan[] {
  return plannedSurfaceSpans(removals);
}

function describeRemoval(removal: SurfaceRemoval): string {
  return `${removal.file}${removal.key === removal.file ? "" : `#${removal.key}`}`;
}

/** Receipt symbols must look like `path#Name`; an asset has no member. */
function receiptSubject(removal: SurfaceRemoval): string {
  return removal.kind === "unused-asset" ? `${removal.file}#__asset__` : removal.subject;
}

function removalSpan(removal: SurfaceRemoval): string {
  if (removal.wholeFile) return `${removal.file}:1-${Math.max(1, removal.lines)}`;
  const start = Math.min(...removal.edits.map((edit) => edit.startLine));
  const end = Math.max(...removal.edits.map((edit) => edit.endLine));
  return `${removal.file}:${start}-${end}`;
}

/**
 * `shrike clean --with env|i18n|config-keys|assets|surface` removes a static
 * string-surface key or asset in a branch worktree.
 *
 * The analysis stays opt-in and fails closed: a dynamic access suppresses the
 * family and this command refuses to guess. Every result is verified against
 * the configured checks; a regression or an incomplete deletion is reverted.
 * The `external-consumer` gap is recorded in the receipt because a key can be
 * read outside the analyzed source.
 */
export async function surfaceCleanup(
  root: string,
  args: ParsedArgs,
  withValue: string,
): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "help", "with", "allow-dirty", "tier", "dry-run", "quiet", "in-place",
    "base", "all", "session", "tests", "deps", "members", "css", "flags", "routes",
  ]);
  if (
    hasFlag(args, "base") ||
    booleanFlag(args, "all") ||
    booleanFlag(args, "session") ||
    booleanFlag(args, "tests") ||
    booleanFlag(args, "deps") ||
    booleanFlag(args, "members") ||
    booleanFlag(args, "css") ||
    booleanFlag(args, "flags") ||
    booleanFlag(args, "routes")
  ) {
    throw new UsageError(
      `${withValue} is a current-state action; it cannot be combined with --base, --all, --session, --tests, --deps, --members, --css, --flags, or --routes`,
    );
  }
  if (booleanFlag(args, "in-place")) {
    throw new UsageError(`${withValue} always verifies in a worktree; --in-place is not supported`);
  }
  const options: SurfaceOptions | undefined = surfaceOptionsFor(withValue);
  if (options === undefined) {
    throw new UsageError(`--with ${withValue} is not a string-surface family`);
  }

  const config = await loadConfig(root);
  if (isDirty(root) && !(booleanFlag(args, "allow-dirty") || config.verification.allowDirty)) {
    throw new UsageError(`clean --with ${withValue} requires a clean working tree (or pass --allow-dirty)`);
  }
  const tier: VerificationTier = parseTier(stringFlag(args, "tier"), config.verification.tier);
  const snapshot = await analyze(root, config);
  const report = analyzeSurface(root, snapshot, {
    ...options,
    cacheDir: cacheDirectory(root, config),
  });
  if (report.blockers.length > 0) {
    const details = report.blockers
      .map((blocker) => `${blocker.kind}: ${blocker.file}: ${blocker.reason}`)
      .sort(compareText)
      .join("\n");
    throw new CliError(
      ExitCode.COULD_NOT_RUN,
      "surface-incomplete",
      `the ${withValue} search is incomplete; no surface key can be removed safely`,
      details,
    );
  }

  const { removals, skipped } = surfaceRemovals(root, report);
  const summary = {
    scope: "current" as const,
    action: removals.length === 0
      ? "remove-surface"
      : [...new Set(removals.map((removal) => removal.action))].length === 1
        ? removals[0]?.action ?? "remove-surface"
        : "remove-surface",
    removals: removals.map((removal) => ({
      subject: removal.subject,
      action: removal.action,
      file: removal.file,
      key: removal.key,
      lines: removal.lines,
      startLine: removal.wholeFile ? 1 : Math.min(...removal.edits.map((edit) => edit.startLine)),
      endLine: removal.wholeFile
        ? Math.max(1, removal.lines)
        : Math.max(...removal.edits.map((edit) => edit.endLine)),
    })),
    skipped,
  };

  if (removals.length === 0) {
    if (booleanFlag(args, "json")) {
      writeJson({ ...summary, outcome: "clean", receipts: [] });
    } else {
      writeHuman(`Shrike: no safe ${withValue} surface removals to apply.`);
      if (skipped.length > 0) {
        writeHuman(`  ${skipped.length} key(s) stayed advisory (no whole-line edit).`);
      }
    }
    return ExitCode.OK;
  }
  if (booleanFlag(args, "dry-run")) {
    if (booleanFlag(args, "json")) {
      writeJson(summary);
    } else {
      writeHuman(`Shrike: ${removals.length} verified surface removal(s)`);
      for (const removal of removals) {
        writeHuman(`  ${describeRemoval(removal)}  (${removal.action}, ${removal.lines} line(s))`);
      }
      if (skipped.length > 0) writeHuman(`  ${skipped.length} key(s) stayed advisory.`);
    }
    return ExitCode.FINDINGS;
  }

  const checks = orderedChecks(
    config.checks.length > 0 ? config.checks : detectRepositoryChecks(root, { tier }),
  );
  if (checks.length === 0) {
    throw new UsageError("no verification checks were found; configure checks or add typecheck/lint/test scripts");
  }

  const head = headCommit(root);
  const suffix = snapshot.graphHash.replace(/^blake3:/, "").slice(0, 12);
  const branch = `${config.pr.branchPrefix}-surface-${suffix}`;
  const batchId = `batch_surface_${suffix}`;
  const subjects = removals.map((removal) => receiptSubject(removal));
  const files = [...new Set(removals.map((removal) => removal.file))].sort(compareText);
  const action = summary.action;
  const result = await runCurrentStateAction({
    root,
    head,
    graphHash: snapshot.graphHash,
    config,
    branch,
    batchId,
    action: action,
    symbols: subjects,
    files: files,
    checks,
    planned: plannedSpans(removals),
    apply: (workingRoot) => applySurfaceRemovals(workingRoot, removals).lines,
    evidence: removals.map((removal) => ({
      kind: "reference-search",
      status: "supports" as const,
      coverage: "partial" as const,
      detail: `${removal.subject} has no analyzed static reference; planned ${removalSpan(removal)}`,
    })),
    gaps: [{
      kind: "external-consumer",
      reason: "a string-surface key can be read outside the analyzed source; the explicit opt-in and configured checks are the policy decision",
    }],
    rejectionReason: "surface removal regressed a check",
    commitMessage: `shrike: remove ${formatCount(removals.length, "surface key")} (${batchId})`,
    afterApply: (workingRoot) => removals
      .filter((removal) => removal.binary && existsSync(join(workingRoot, removal.file)))
      .map((removal) => ({
        symbols: [removal.subject],
        files: [removal.file],
        check: "asset-deletion",
        signature: "present",
        reason: "a binary asset was not removed",
      })),
  });
  if (result.outcome === "rejected") {
    if (booleanFlag(args, "json")) {
      writeJson({
        ...summary,
        outcome: "rejected",
        receipts: [relative(root, result.receiptPath)],
      });
    } else {
      writeHuman(
        `Shrike: surface removal rejected by ${result.rejected.map((item) => item.check).join(", ")}; changes reverted.`,
      );
    }
    return ExitCode.FINDINGS;
  }
  if (booleanFlag(args, "json")) {
    writeJson({
      ...summary,
      outcome: "verified",
      receipts: [relative(root, result.receiptPath)],
    });
  } else {
    writeHuman(`Verified ${batchId}: removed ${removals.length} surface key(s).`);
  }
  return ExitCode.OK;
}
