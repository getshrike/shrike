import { readFileSync } from "node:fs";
import { relative } from "node:path";

import {
  booleanFlag, hasFlag, rejectUnknownFlags, stringFlag, type ParsedArgs,
} from "../args.ts";
import { removeSpans, type SpanRemoval } from "../apply.ts";
import { loadConfig, type VerificationTier } from "../config.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { headCommit, isDirty } from "../git.ts";
import { analyze } from "../session.ts";
import { writeHuman, writeJson } from "../output.ts";
import { compareText, orderedChecks, parseTier, runCurrentStateAction } from "../receipts.ts";
import { utf8ByteLength, utf8ByteOffsetToUtf16 } from "@shrike/protocol";
import { detectRepositoryChecks, type PlannedSpan } from "@shrike/verifier";
import type { Snapshot } from "../cli-types.ts";

export interface DeadBranchRemoval extends SpanRemoval {
  subject: string;
  test: string;
  branch: string;
  startLine: number;
  endLine: number;
  lines: number;
  partialStart: boolean;
  partialEnd: boolean;
}

/**
 * Collect literal dead branches with exact, still-valid removal spans.
 *
 * The engine records the span at analysis time; the CLI re-reads the file and
 * re-checks the boolean test before editing. A stale or malformed span is
 * skipped, never applied.
 */
export function deadBranchRemovals(
  snapshot: Snapshot,
  root: string,
): { removals: DeadBranchRemoval[]; skipped: string[] } {
  const removals: DeadBranchRemoval[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  const unusedFiles = new Set(snapshot.unusedFiles ?? []);
  for (const file of snapshot.files) {
    const records = file.deadBranches ?? [];
    if (records.length === 0) continue;
    // Match the cleanup projection: a generated file and a file that is
    // already a whole-file candidate are not branch-removal subjects.
    if (file.generated || unusedFiles.has(file.path)) continue;
    let content: string;
    try {
      content = readFileSync(`${root}/${file.path}`, "utf8");
    } catch {
      skipped.push(...records.map((record) => `${file.path}#${record.branch}@${record.removalSpan.line}`));
      continue;
    }
    for (const record of records) {
      const subject = `${file.path}#${record.branch}@${record.removalSpan.line}`;
      const span = record.removalSpan;
      const statement = record.span;
      const bytes = utf8ByteLength(content);
      if (
        !Number.isInteger(span.start) || !Number.isInteger(span.end)
        || !Number.isInteger(statement.start) || !Number.isInteger(statement.end)
        || span.start < 0 || span.end > bytes || span.end <= span.start ||
        statement.start < 0 || statement.end > bytes || statement.end <= statement.start
      ) {
        skipped.push(subject);
        continue;
      }
      const spanStart = utf8ByteOffsetToUtf16(content, span.start);
      const spanEnd = utf8ByteOffsetToUtf16(content, span.end);
      const statementStart = utf8ByteOffsetToUtf16(content, statement.start);
      const statementEnd = utf8ByteOffsetToUtf16(content, statement.end);
      const statementText = content.slice(statementStart, statementEnd).trimStart();
      const removalText = content.slice(spanStart, spanEnd).trimStart();
      const expectedTest = record.branch === "then" ? "false" : "true";
      const valid = record.test === expectedTest &&
        (record.branch === "then"
          ? /^if\s*\(\s*false\s*\)/.test(removalText)
          : /^if\s*\(\s*true\s*\)/.test(statementText) && removalText.startsWith("else"));
      if (!valid) {
        skipped.push(subject);
        continue;
      }
      const key = `${file.path}\u0000${span.start}\u0000${span.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const startLine = Math.max(1, span.line);
      const endLine = Math.max(1, span.endLine ?? span.line);
      const lineStart = content.lastIndexOf("\n", spanStart - 1) + 1;
      const lineEnd = content.indexOf("\n", spanEnd);
      const prefix = content.slice(lineStart, spanStart);
      const suffix = content.slice(spanEnd, lineEnd === -1 ? content.length : lineEnd);
      // A removal that starts or ends mid-line rewrites the boundary lines
      // instead of deleting them; the diff may keep either one as context.
      const partial = prefix.trim() !== "" || suffix.trim() !== "";
      removals.push({
        file: file.path,
        subject,
        test: record.test,
        branch: record.branch,
        start: span.start,
        end: span.end,
        startLine,
        endLine,
        lines: endLine - startLine + 1,
        partialStart: partial,
        partialEnd: partial,
      });
    }
  }
  removals.sort((left, right) =>
    compareText(left.file, right.file) || left.start - right.start || compareText(left.subject, right.subject));
  skipped.sort(compareText);
  return { removals, skipped };
}

function plannedSpans(removals: DeadBranchRemoval[], snapshot: Snapshot): PlannedSpan[] {
  const byFile = new Map(snapshot.files.map((file) => [file.path, file]));
  return removals.map((removal) => {
    const lines = byFile.get(removal.file)?.lines ?? removal.endLine;
    return {
      file: removal.file,
      startLine: Math.max(1, removal.startLine),
      endLine: Math.max(1, Math.min(lines, removal.endLine)),
      partialStart: removal.partialStart,
      partialEnd: removal.partialEnd,
    };
  });
}

/**
 * `shrike clean --branches` removes a branch that a boolean literal makes
 * unreachable. The engine only records shapes whose removal needs no rewrite,
 * and the CLI verifies the edit in a branch worktree.
 */
export async function branchesCleanup(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "help", "branches", "with", "in-place", "allow-dirty", "tier", "dry-run", "quiet",
  ]);
  if (
    hasFlag(args, "base") || booleanFlag(args, "all") || booleanFlag(args, "session")
    || booleanFlag(args, "deps") || booleanFlag(args, "move-deps")
    || booleanFlag(args, "members") || booleanFlag(args, "css")
    || booleanFlag(args, "css-token") || booleanFlag(args, "keyframes")
    || booleanFlag(args, "font-face") || booleanFlag(args, "flags")
  ) {
    throw new UsageError(
      "--branches is a current-state action; it cannot be combined with --base, --all, --session, --deps, --move-deps, --members, --css, --css-token, --keyframes, --font-face, or --flags",
    );
  }
  if (booleanFlag(args, "in-place")) {
    throw new UsageError("--branches always verifies in a worktree; --in-place is not supported");
  }
  const config = await loadConfig(root);
  if (isDirty(root) && !config.verification.allowDirty) {
    throw new UsageError("clean --branches requires a clean working tree");
  }
  const tier: VerificationTier = parseTier(stringFlag(args, "tier"), config.verification.tier);
  const snapshot = await analyze(root, config);
  const { removals, skipped } = deadBranchRemovals(snapshot, root);
  if (removals.length === 0) {
    if (booleanFlag(args, "json")) {
      writeJson({
      scope: "current",
        action: "remove-branch",
        removals: [],
        skipped,
        outcome: "clean",
        receipts: [],
      });
    } else {
      writeHuman("Shrike: no safe dead-branch removals to apply.");
      if (skipped.length > 0) {
        writeHuman(`  ${skipped.length} branch(es) stayed advisory (no exact removable span).`);
      }
    }
    return ExitCode.OK;
  }
  if (booleanFlag(args, "dry-run")) {
    if (booleanFlag(args, "json")) {
      writeJson({ scope: "current", action: "remove-branch", removals, skipped });
    } else {
      writeHuman(`Shrike: ${removals.length} verified dead-branch removal(s)`);
      for (const removal of removals) {
        writeHuman(`  ${removal.file}:${removal.startLine}  ${removal.branch} (${removal.lines} line(s))`);
      }
      if (skipped.length > 0) writeHuman(`  ${skipped.length} branch(es) stayed advisory.`);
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
  const branch = `${config.pr.branchPrefix}-branches-${suffix}`;
  const batchId = `batch_branches_${suffix}`;
  const subjects = removals.map((removal) => removal.subject);
  const files = [...new Set(removals.map((removal) => removal.file))].sort(compareText);
  const result = await runCurrentStateAction({
    root,
    head,
    graphHash: snapshot.graphHash,
    config,
    branch,
    batchId,
    action: "remove-branch",
    symbols: subjects,
    files,
    checks,
    planned: plannedSpans(removals, snapshot),
    apply: (workingRoot) => removeSpans(workingRoot, removals).lines,
    evidence: removals.map((removal) => ({
      kind: "reachability",
      status: "supports" as const,
      coverage: "complete" as const,
      detail: `if (${removal.test}) makes the ${removal.branch} branch unreachable`,
    })),
    gaps: [],
    rejectionReason: "dead-branch removal regressed a check",
    commitMessage: `shrike: remove ${removals.length} dead branches (${batchId})`,
  });
  if (result.outcome === "rejected") {
    if (booleanFlag(args, "json")) {
      writeJson({
      scope: "current",
      action: "remove-branch",
      removals,
      skipped,
        outcome: "rejected",
        receipts: [relative(root, result.receiptPath)],
      });
    } else {
      writeHuman(
        `Shrike: dead-branch removal rejected by ${result.rejected.map((item) => item.check).join(", ")}; changes reverted.`,
      );
    }
    return ExitCode.FINDINGS;
  }
  if (booleanFlag(args, "json")) {
    writeJson({
      scope: "current",
      action: "remove-branch",
      removals,
      skipped,
      outcome: "verified",
      receipts: [relative(root, result.receiptPath)],
    });
  } else {
    writeHuman(`Verified ${batchId}: removed ${removals.length} dead branch(es).`);
  }
  return ExitCode.OK;
}
