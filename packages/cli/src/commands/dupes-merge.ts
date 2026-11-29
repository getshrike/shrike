import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import {
  booleanFlag, hasFlag, rejectUnknownFlags, stringFlag, type ParsedArgs,
} from "../args.ts";
import { cacheDirectory, engineConfig, loadConfig, type VerificationTier } from "../config.ts";
import { requestEngine } from "../engine.ts";
import { CliError, ExitCode, UsageError } from "../errors.ts";
import {
  commitAll, createBranchWorktree, headCommit, isDirty, restoreAll,
} from "../git.ts";
import { writePatch } from "../apply.ts";
import { loadOrCaptureBaseline } from "../baseline.ts";
import { analyze } from "../session.ts";
import { writeHuman, writeJson } from "../output.ts";
import type { DuplicationReport } from "../cli-types.ts";
import {
  writeReceipt,
} from "@shrike/receipts";
import {
  blockingChecks, compareChecks, compareText, deletionCoverageRejection, makeCurrentStateReceipt, orderedChecks, parseTier, rejectionsFor,
} from "../receipts.ts";
import {
  detectRepositoryChecks, runChecks,
} from "@shrike/verifier";

function patchFiles(patch: string): string[] {
  const files = new Set<string>();
  for (const line of patch.split("\n")) {
    const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (match?.[2]) files.add(match[2]);
  }
  return [...files].sort(compareText);
}

function removedLines(patch: string): number {
  let lines = 0;
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("--- ") || raw.startsWith("+++ ")) continue;
    if (raw.startsWith("-")) lines += 1;
  }
  return lines;
}

/**
 * `shrike clean --with dupes --merge-patch <file>` verifies a merge that a
 * human or agent wrote.
 *
 * The plan forbids automatic merges: a clone group is a candidate, not a
 * transform. This command applies the supplied patch in a branch worktree,
 * runs the configured checks against a baseline, records the duplicate groups
 * and patch in a receipt, and reverts on any regression.
 */
export async function dupesMergeCleanup(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "help", "with", "merge-patch", "allow-dirty", "tier", "dry-run",
    "quiet", "in-place", "base", "all", "session", "tests", "deps", "members",
    "css", "flags", "routes",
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
      "dupes is a current-state action; it cannot be combined with --base, --all, --session, --tests, --deps, --members, --css, --flags, or --routes",
    );
  }
  if (booleanFlag(args, "in-place")) {
    throw new UsageError("dupes always verifies in a worktree; --in-place is not supported");
  }
  const patchFlag = stringFlag(args, "merge-patch");
  if (patchFlag === undefined) {
    throw new UsageError(
      "clean --with dupes requires --merge-patch <file>; Shrike verifies a human/agent-written merge and never invents one",
    );
  }
  const patchPath = resolve(root, patchFlag);
  if (!existsSync(patchPath)) {
    throw new UsageError(`merge patch not found: ${patchFlag}`);
  }
  const patch = readFileSync(patchPath, "utf8");
  const touched = patchFiles(patch);
  if (touched.length === 0) {
    throw new UsageError(`merge patch ${patchFlag} does not contain a git diff`);
  }

  const config = await loadConfig(root);
  if (isDirty(root) && !config.verification.allowDirty) {
    throw new UsageError("clean --with dupes requires a clean working tree");
  }
  const tier: VerificationTier = parseTier(stringFlag(args, "tier"), config.verification.tier);
  const snapshot = await analyze(root, config);
  const report = await requestEngine<DuplicationReport>("dupes", {
    root,
    config: engineConfig(config),
    cacheDir: cacheDirectory(root, config),
    options: {
      mode: config.analysis.duplication.mode,
      near: config.analysis.duplication.near,
      minLines: config.analysis.duplication.minLines,
      minTokens: config.analysis.duplication.minTokens,
      maxGroups: config.analysis.duplication.maxGroups,
    },
  });
  if (report.cloneGroups.length === 0) {
    throw new UsageError("no duplicate groups were found; run `shrike dupes` before writing a merge patch");
  }
  const touchedSet = new Set(touched);
  const groups = report.cloneGroups.filter((group) =>
    group.instances.some((instance) => touchedSet.has(instance.file)));
  if (groups.length === 0) {
    throw new UsageError(
      "the merge patch does not touch a duplicate instance; write the merge against a group from `shrike dupes`",
    );
  }
  const symbols = groups.map((group) => {
    const file = group.instances[0]?.file ?? "duplication";
    return `${file}#${group.id}`;
  }).sort(compareText);
  const summary = {
    scope: "current" as const,
    action: "merge-duplicate",
    groups: groups.map((group) => ({
      id: group.id,
      family: group.family,
      lines: group.lines,
      instances: group.instances.map((instance) => `${instance.file}:${instance.startLine}-${instance.endLine}`),
    })),
    files: touched,
  };
  if (booleanFlag(args, "dry-run")) {
    if (booleanFlag(args, "json")) {
      writeJson(summary);
    } else {
      writeHuman(`Shrike: ${groups.length} duplicate group(s) in the merge patch`);
      for (const group of groups) writeHuman(`  ${group.id}  ${group.family}  ${group.lines} line(s)`);
      for (const file of touched) writeHuman(`  ${file}`);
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
  const branch = `${config.pr.branchPrefix}-dupes-${suffix}`;
  const worktree = createBranchWorktree(root, branch, head);
  const workingRoot = worktree.directory;
  const batchId = `batch_dupes_${suffix}`;
  try {
    const baseline = await loadOrCaptureBaseline(root, workingRoot, head, checks, config);
    const applied = spawnSync("git", ["apply", "--whitespace=nowarn", patchPath], {
      cwd: workingRoot,
      encoding: "utf8",
    });
    if (applied.status !== 0) {
      throw new CliError(
        ExitCode.COULD_NOT_RUN,
        "merge-patch-failed",
        `could not apply merge patch ${patchFlag}`,
        applied.stderr.trim(),
      );
    }
    const generatedPatchPath = writePatch(root, workingRoot, batchId);
    const generatedPatch = readFileSync(generatedPatchPath, "utf8");
    if (generatedPatch.trim() === "") {
      throw new UsageError(`merge patch ${patchFlag} produced no changes`);
    }
    const compared = compareChecks(
      await runChecks(checks.map((check) => ({ ...check, cwd: workingRoot })), { cwd: workingRoot }),
      baseline,
    );
    const blocking = blockingChecks(compared);
    const rejected = rejectionsFor(symbols, touched, blocking, "duplicate merge regressed a check");
    const outcome = rejected.length === 0 ? "verified" : "rejected";
    const receipt = makeCurrentStateReceipt({
      root,
      head,
      graphHash: snapshot.graphHash,
      batchId,
      action: "merge-duplicate",
      symbols,
      files: touched,
      linesRemoved: removedLines(generatedPatch),
      patchPath: generatedPatchPath,
      checks: compared,
      outcome,
      rejected,
      evidence: groups.map((group) => ({
        kind: "duplication",
        status: "supports" as const,
        coverage: "complete" as const,
        detail: `${group.id} has ${group.instances.length} instance(s) across ${group.lines} line(s); ${group.instances.map((instance) => `${instance.file}:${instance.startLine}-${instance.endLine}`).join(", ")}`,
      })),
      gaps: [{
        kind: "merge-patch",
        reason: "the merge is human/agent-authored; the configured checks are the verification",
      }],
    });
    const receiptPath = writeReceipt(root, receipt);
    if (outcome === "rejected") {
      restoreAll(workingRoot);
      if (booleanFlag(args, "json")) {
        writeJson({
          ...summary,
          outcome: "rejected",
          receipts: [relative(root, receiptPath)],
        });
      } else {
        writeHuman(
          `Shrike: duplicate merge rejected by ${rejected.map((item) => item.check).join(", ")}; changes reverted.`,
        );
      }
      return ExitCode.FINDINGS;
    }
    commitAll(workingRoot, `shrike: merge ${groups.length} duplicate group(s) (${batchId})`);
    if (booleanFlag(args, "json")) {
      writeJson({
        ...summary,
        outcome: "verified",
        receipts: [relative(root, receiptPath)],
      });
    } else {
      writeHuman(`Verified ${batchId}: merged ${groups.length} duplicate group(s).`);
    }
    return ExitCode.OK;
  } catch (error) {
    try { restoreAll(workingRoot); } catch { /* best effort */ }
    throw error;
  } finally {
    worktree.cleanup();
  }
}
