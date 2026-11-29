import { relative } from "node:path";

import {
  booleanFlag, hasFlag, rejectUnknownFlags, stringFlag, type ParsedArgs,
} from "../args.ts";
import { removeSpans, type SpanRemoval } from "../apply.ts";
import { loadConfig, type ShrikeConfig, type VerificationTier } from "../config.ts";
import { projectCleanup } from "../cleanup.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { headCommit, isDirty } from "../git.ts";
import { analyze } from "../session.ts";
import { writeHuman, writeJson } from "../output.ts";
import { orderedChecks, parseTier, runCurrentStateAction } from "../receipts.ts";
import { detectRepositoryChecks, type PlannedSpan } from "@shrike/verifier";
import type { CleanupCandidate } from "@shrike/protocol";
import type { Snapshot } from "../cli-types.ts";
import { compareText } from "../report/format.ts";


interface MemberRemoval extends SpanRemoval {
  subject: string;
  name: string;
  startLine: number;
  endLine: number;
  lines: number;
}

const MEMBER_CODES = new Set([
  "unused_class_member",
  "unused_enum_member",
  "unused_namespace_member",
]);

/** The engine puts the member name in the final backticked segment. */
function memberName(message: string): string | null {
  const matches = [...message.matchAll(/`([^`]+)`/g)];
  return matches.length > 0 ? matches[matches.length - 1]![1]! : null;
}

function subjectParts(subject: string): { file: string; name: string } | null {
  const hash = subject.indexOf("#");
  if (hash <= 0 || hash === subject.length - 1) return null;
  return { file: subject.slice(0, hash), name: subject.slice(hash + 1) };
}

/**
 * Join each promoted candidate back to the diagnostic that carries its exact
 * removal span. A candidate without a span is a stale or advisory finding and
 * must never be guessed at.
 */
function removalsFor(
  snapshot: Snapshot,
  candidates: CleanupCandidate[],
): { removals: MemberRemoval[]; skipped: string[] } {
  const removals: MemberRemoval[] = [];
  const skipped: string[] = [];
  for (const candidate of candidates) {
    if (candidate.kind !== "unused-member" || candidate.action !== "remove-member") continue;
    if (candidate.confidence === "blocked") {
      skipped.push(candidate.subject);
      continue;
    }
    const parts = subjectParts(candidate.subject);
    if (!parts) {
      skipped.push(candidate.subject);
      continue;
    }
    const diagnostic = (snapshot.diagnostics ?? []).find((item) =>
      item.file === parts.file &&
      MEMBER_CODES.has(item.code) &&
      memberName(item.message) === parts.name &&
      item.removalSpan !== undefined,
    );
    const span = diagnostic?.removalSpan;
    if (!span) {
      skipped.push(candidate.subject);
      continue;
    }
    const startLine = Math.max(1, span.line);
    const endLine = Math.max(startLine, span.endLine ?? startLine);
    removals.push({
      subject: candidate.subject,
      file: parts.file,
      name: parts.name,
      start: span.start,
      end: span.end,
      startLine,
      endLine,
      lines: endLine - startLine + 1,
    });
  }
  removals.sort((left, right) =>
    compareText(left.file, right.file) ||
    left.start - right.start ||
    compareText(left.name, right.name));
  return { removals, skipped: skipped.sort() };
}

function plannedSpans(removals: MemberRemoval[], snapshot: Snapshot): PlannedSpan[] {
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
 * `shrike clean --members` removes private class members, enum variants, and
 * namespace members that the engine marked with an exact removal span. Public
 * class members stay advisory. The action runs in a branch worktree, applies
 * the typecheck first, and reverts on any regression or incomplete deletion.
 */
export async function membersCleanup(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "help", "members", "in-place", "allow-dirty", "tier", "dry-run", "quiet",
  ]);
  if (hasFlag(args, "base") || booleanFlag(args, "all") || booleanFlag(args, "session") || booleanFlag(args, "deps")) {
    throw new UsageError("--members is a current-state action; it cannot be combined with --base, --all, --session, or --deps");
  }
  if (booleanFlag(args, "in-place")) {
    throw new UsageError("--members always verifies in a worktree; --in-place is not supported");
  }
  const config = await loadConfig(root);
  if (isDirty(root) && !config.verification.allowDirty) {
    throw new UsageError("clean --members requires a clean working tree");
  }
  const tier: VerificationTier = parseTier(stringFlag(args, "tier"), config.verification.tier);
  const snapshot = await analyze(root, config);
  const projection = await projectCleanup(snapshot, {
    includeKinds: ["unused-member"],
    requireRemovalAssertion: false,
  });
  const { removals, skipped } = removalsFor(snapshot, projection.candidates);
  if (removals.length === 0) {
    if (booleanFlag(args, "json")) {
      writeJson({
      scope: "current",
        action: "remove-member",
        removals: [],
        skipped,
        outcome: "clean",
        receipts: [],
      });
    } else {
      writeHuman("Shrike: no safe member removals to apply.");
      if (skipped.length > 0) {
        writeHuman(`  ${skipped.length} candidate(s) stayed advisory (no exact removal span).`);
      }
    }
    return ExitCode.OK;
  }
  if (booleanFlag(args, "dry-run")) {
    if (booleanFlag(args, "json")) {
      writeJson({ scope: "current", action: "remove-member", removals, skipped });
    } else {
      writeHuman(`Shrike: ${removals.length} verified member removal(s)`);
      for (const removal of removals) {
        writeHuman(`  ${removal.file}  ${removal.name}  (${removal.lines} line(s))`);
      }
      if (skipped.length > 0) {
        writeHuman(`  ${skipped.length} candidate(s) stayed advisory.`);
      }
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
  const branch = `${config.pr.branchPrefix}-members-${suffix}`;
  const batchId = `batch_members_${suffix}`;
  const subjects = removals.map((removal) => removal.subject);
  const files = [...new Set(removals.map((removal) => removal.file))].sort();
  const result = await runCurrentStateAction({
    root,
    head,
    graphHash: snapshot.graphHash,
    config,
    branch,
    batchId,
    action: "remove-member",
    symbols: subjects,
    files: files,
    checks,
    planned: plannedSpans(removals, snapshot),
    apply: (workingRoot) => removeSpans(workingRoot, removals).lines,
    evidence: projection.candidates
      .filter((candidate) => subjects.includes(candidate.subject))
      .flatMap((candidate) => candidate.evidence)
      .map((item) => ({
        kind: item.kind,
        status: item.status,
        coverage: item.coverage,
        detail: item.detail,
      })),
    gaps: projection.candidates
      .filter((candidate) => subjects.includes(candidate.subject))
      .flatMap((candidate) => candidate.gaps)
      .map((gap) => ({ kind: gap.kind, reason: gap.reason })),
    rejectionReason: "member removal regressed a check",
    commitMessage: `shrike: remove ${removals.length} unused members (${batchId})`,
  });
  if (result.outcome === "rejected") {
    if (booleanFlag(args, "json")) {
      writeJson({
      scope: "current",
      action: "remove-member",
      removals,
      skipped,
        outcome: "rejected",
        receipts: [relative(root, result.receiptPath)],
      });
    } else {
      writeHuman(
        `Shrike: member removal rejected by ${result.rejected.map((item) => item.check).join(", ")}; changes reverted.`,
      );
    }
    return ExitCode.FINDINGS;
  }
  if (booleanFlag(args, "json")) {
    writeJson({
      scope: "current",
      action: "remove-member",
      removals,
      skipped,
      outcome: "verified",
      receipts: [relative(root, result.receiptPath)],
    });
  } else {
    writeHuman(`Verified ${batchId}: removed ${removals.length} unused member(s).`);
  }
  return ExitCode.OK;
}
