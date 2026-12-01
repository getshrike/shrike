import { readFileSync } from "node:fs";
import { relative } from "node:path";

import {
  booleanFlag, hasFlag, rejectUnknownFlags, stringFlag, type ParsedArgs,
} from "../args.ts";
import { removeSpans, type SpanRemoval } from "../apply.ts";
import { cacheDirectory, engineConfig, loadConfig, type VerificationTier } from "../config.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { requestEngine } from "../engine.ts";
import { headCommit, isDirty } from "../git.ts";
import { analyze } from "../session.ts";
import { writeHuman, writeJson } from "../output.ts";
import { compareText, orderedChecks, parseTier, runCurrentStateAction } from "../receipts.ts";
import { utf8ByteLength, utf8ByteOffsetToUtf16 } from "@shrike/protocol";
import { detectRepositoryChecks, type PlannedSpan } from "@shrike/verifier";
import type { FlagsReport, Snapshot } from "../cli-types.ts";

export interface FlagRemoval extends SpanRemoval {
  subject: string;
  names: string[];
  dead: string[];
  startLine: number;
  endLine: number;
  lines: number;
}

/**
 * Collect literal-constant guards whose live path is empty.
 *
 * The engine only emits a removal span for a whole `if` statement whose
 * executing branch contains no code. The CLI still re-reads the exact bytes and
 * refuses anything that is not an `if` statement, so a stale or malformed span
 * can never authorize an edit.
 */
export function flagRemovals(
  report: FlagsReport,
  root: string,
): { removals: FlagRemoval[]; skipped: string[] } {
  const groups = new Map<string, {
    file: string;
    start: number;
    end: number;
    line: number;
    endLine: number;
    names: Set<string>;
    dead: Set<string>;
  }>();
  const skipped: string[] = [];
  for (const flag of report.flags) {
    const branches = flag.branches ?? [];
    if (branches.length === 0) continue;
    const safeFlag = !flag.dynamic
      && (flag.state === "on" || flag.state === "off")
      && flag.retirement.includes("literal-constant");
    for (const branch of branches) {
      if (!safeFlag || !branch.removalSpan) {
        skipped.push(`${branch.file}#${flag.name}`);
        continue;
      }
      const span = branch.removalSpan;
      const key = `${branch.file}\u0000${span.start}\u0000${span.end}`;
      const existing = groups.get(key);
      if (existing) {
        existing.names.add(flag.name);
        existing.dead.add(branch.dead);
      } else {
        groups.set(key, {
          file: branch.file,
          start: span.start,
          end: span.end,
          line: Math.max(1, span.line),
          endLine: Math.max(1, span.endLine ?? span.line),
          names: new Set([flag.name]),
          dead: new Set([branch.dead]),
        });
      }
    }
  }
  const removals: FlagRemoval[] = [];
  for (const group of groups.values()) {
    let content: string;
    try {
      content = readFileSync(`${root}/${group.file}`, "utf8");
    } catch {
      skipped.push(`${group.file}#${[...group.names].sort(compareText).join(",")}`);
      continue;
    }
    if (
      !Number.isInteger(group.start) || !Number.isInteger(group.end)
      || group.start < 0 || group.end > utf8ByteLength(content) || group.end <= group.start
    ) {
      skipped.push(`${group.file}#${[...group.names].sort(compareText).join(",")}`);
      continue;
    }
    const text = content.slice(
      utf8ByteOffsetToUtf16(content, group.start),
      utf8ByteOffsetToUtf16(content, group.end),
    );
    if (!text.trimStart().startsWith("if") || !text.includes("(") || !text.trimEnd().endsWith("}")) {
      skipped.push(`${group.file}#${[...group.names].sort(compareText).join(",")}`);
      continue;
    }
    const names = [...group.names].sort(compareText);
    const dead = [...group.dead].sort(compareText);
    removals.push({
      file: group.file,
      subject: `${group.file}#${names.join(",")}`,
      names,
      dead,
      start: group.start,
      end: group.end,
      startLine: group.line,
      endLine: group.endLine,
      lines: group.endLine - group.line + 1,
    });
  }
  removals.sort((left, right) =>
    compareText(left.file, right.file) || left.start - right.start || compareText(left.subject, right.subject));
  skipped.sort(compareText);
  return { removals, skipped };
}

function plannedSpans(removals: FlagRemoval[], snapshot: Snapshot): PlannedSpan[] {
  const byFile = new Map(snapshot.files.map((file) => [file.path, file]));
  return removals.map((removal) => {
    const lines = byFile.get(removal.file)?.lines ?? removal.endLine;
    return {
      file: removal.file,
      startLine: Math.max(1, removal.startLine),
      endLine: Math.max(1, Math.min(lines, removal.endLine)),
    };
  });
}

/**
 * `shrike clean --flags` removes a literal-constant guard when the branch that
 * executes is empty. The engine never emits a removal span for a non-empty live
 * branch, and the CLI verifies the edit in a branch worktree.
 */
export async function flagsCleanup(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "help", "flags", "with", "in-place", "allow-dirty", "tier", "dry-run", "quiet",
  ]);
  if (
    hasFlag(args, "base") || booleanFlag(args, "all") || booleanFlag(args, "session")
    || booleanFlag(args, "deps") || booleanFlag(args, "members") || booleanFlag(args, "css")
  ) {
    throw new UsageError("--flags is a current-state action; it cannot be combined with --base, --all, --session, --deps, --members, or --css");
  }
  if (booleanFlag(args, "in-place")) {
    throw new UsageError("--flags always verifies in a worktree; --in-place is not supported");
  }
  const config = await loadConfig(root);
  if (isDirty(root) && !config.verification.allowDirty) {
    throw new UsageError("clean --flags requires a clean working tree");
  }
  const tier: VerificationTier = parseTier(stringFlag(args, "tier"), config.verification.tier);
  const snapshot = await analyze(root, config);
  const report = await requestEngine<FlagsReport>("flags", {
    root,
    config: engineConfig(config),
    cacheDir: cacheDirectory(root, config),
    options: {
      providers: config.analysis.flags.providers,
      maxAgeDays: config.analysis.flags.maxAgeDays,
    },
  });
  const { removals, skipped } = flagRemovals(report, root);
  if (removals.length === 0) {
    if (booleanFlag(args, "json")) {
      writeJson({
      scope: "current",
        action: "remove-flag-branch",
        removals: [],
        skipped,
        outcome: "clean",
        receipts: [],
      });
    } else {
      writeHuman("Shrike: no safe flag-branch removals to apply.");
      if (skipped.length > 0) {
        writeHuman(`  ${skipped.length} guard(s) stayed advisory (no exact removable span).`);
      }
    }
    return ExitCode.OK;
  }
  if (booleanFlag(args, "dry-run")) {
    if (booleanFlag(args, "json")) {
      writeJson({ scope: "current", action: "remove-flag-branch", removals, skipped });
    } else {
      writeHuman(`Shrike: ${removals.length} verified flag-branch removal(s)`);
      for (const removal of removals) {
        writeHuman(`  ${removal.file}:${removal.startLine}  ${removal.names.join(", ")}  (${removal.lines} line(s))`);
      }
      if (skipped.length > 0) writeHuman(`  ${skipped.length} guard(s) stayed advisory.`);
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
  const branch = `${config.pr.branchPrefix}-flags-${suffix}`;
  const batchId = `batch_flags_${suffix}`;
  const subjects = removals.map((removal) => removal.subject);
  const files = [...new Set(removals.map((removal) => removal.file))].sort(compareText);
  const result = await runCurrentStateAction({
    root,
    head,
    graphHash: snapshot.graphHash,
    config,
    branch,
    batchId,
    action: "remove-flag-branch",
    symbols: subjects,
    files: files,
    checks,
    planned: plannedSpans(removals, snapshot),
    apply: (workingRoot) => removeSpans(workingRoot, removals).lines,
    evidence: removals.map((removal) => ({
      kind: "flag-state",
      status: "supports" as const,
      coverage: "complete" as const,
      detail: `${removal.names.join(", ")} is a literal constant; the ${removal.dead.join(", ")} branch never executes and the live branch is empty`,
    })),
    gaps: [{
      kind: "runtime-flag-evaluation",
      reason: "Shrike does not evaluate provider SDK flags; only a local literal constant with no other reference is actionable",
    }],
    rejectionReason: "flag-branch removal regressed a check",
    commitMessage: `shrike: remove ${removals.length} dead flag branches (${batchId})`,
  });
  if (result.outcome === "rejected") {
    if (booleanFlag(args, "json")) {
      writeJson({
      scope: "current",
      action: "remove-flag-branch",
      removals,
      skipped,
        outcome: "rejected",
        receipts: [relative(root, result.receiptPath)],
      });
    } else {
      writeHuman(
        `Shrike: flag-branch removal rejected by ${result.rejected.map((item) => item.check).join(", ")}; changes reverted.`,
      );
    }
    return ExitCode.FINDINGS;
  }
  if (booleanFlag(args, "json")) {
    writeJson({
      scope: "current",
      action: "remove-flag-branch",
      removals,
      skipped,
      outcome: "verified",
      receipts: [relative(root, result.receiptPath)],
    });
  } else {
    writeHuman(`Verified ${batchId}: removed ${removals.length} dead flag branch(es).`);
  }
  return ExitCode.OK;
}
