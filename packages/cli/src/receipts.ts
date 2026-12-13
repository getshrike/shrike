import { readFileSync } from "node:fs";
import { relative } from "node:path";

import { compareText } from "./report/format.ts";

import {
  buildReceipt, captureEnvironment, toReceiptChecks, writeReceipt,
  type ReceiptBuild, type ReceiptDeletionCoverage, type ReceiptEvidence, type ReceiptGap,
  type ReceiptRejection, type ReceiptRemovalAssertion,
} from "@shrike/receipts";
import {
  bisectFailure, classifyCheck, detectPackageManager, measureDeletion, runChecks,
  type Baseline, type BisectUnit, type CheckResult, type CheckSpec, type ComparedCheck,
  type PlannedSpan,
} from "@shrike/verifier";
import { commitAll, createBranchWorktree, restoreAll } from "./git.ts";
import { loadOrCaptureBaseline } from "./baseline.ts";
import type { RecoveryReference } from "./recovery.ts";
import { UsageError } from "./errors.ts";
import { VERSION } from "./version.ts";
import type { ShrikeConfig, VerificationTier } from "./config.ts";
import type { Plan, Snapshot } from "./cli-types.ts";
import type { AnalysisPair } from "./session.ts";
import { applySymbols, writePatch } from "./apply.ts";
import { requestEngine } from "./engine.ts";

export interface BatchLike {
  id: string;
  symbols: string[];
  files: string[];
  lines: number;
}

export function makeReceipt(
  root: string,
  pair: AnalysisPair,
  plan: Plan,
  batch: BatchLike,
  checks: ComparedCheck[],
  outcome: string,
  patchPath: string,
  rejected: ReceiptRejection[] = [],
  recovery?: RecoveryReference,
  build?: ReceiptBuild,
  deletionCoverage?: ReceiptDeletionCoverage,
  removalAssertion?: ReceiptRemovalAssertion,
) {
  const policy = plan.policy;
  return buildReceipt({
    tool: { name: "shrike", version: VERSION },
    base: { ref: pair.baseRef, commit: pair.baseCommit, graphHash: pair.base.graphHash },
    head: { commit: pair.headCommit, graphHash: pair.head.graphHash, dirty: pair.dirty },
    plan: { id: plan.id, hash: plan.deltaHash },
    batch: { id: batch.id, symbols: batch.symbols, files: batch.files, linesRemoved: batch.lines, patches: [patchPath || `.shrike/patches/${batch.id}.patch`] },
    checks: toReceiptChecks(checks, { root }),
    outcome: outcome as never,
    rejected,
    policy: {
      entryPolicy: (policy?.entryPolicy as "local" | "production" | undefined) ?? "local",
      maxSymbols: policy?.maxSymbols ?? 50,
      maxFiles: policy?.maxFiles ?? 10,
      allowOversized: policy?.allowOversized ?? false,
    },
    environment: captureEnvironment({ packageManager: detectPackageManager(root) }),
    ...(recovery ? { recovery } : {}),
    ...(build ? { build } : {}),
    ...(deletionCoverage ? { deletionCoverage } : {}),
    ...(removalAssertion ? { removalAssertion } : {}),
  });
}

export function blockingChecks(checks: ComparedCheck[]): ComparedCheck[] {
  return checks.filter((check) => check.required && ["new-failure", "fail", "timeout", "error", "flaky"].includes(check.classification ?? ""));
}

export function rejectionsFor(symbols: string[], files: string[], blocking: ComparedCheck[], reason: string): ReceiptRejection[] {
  return blocking.map((check) => ({
    symbols,
    files,
    check: check.name,
    signature: check.signature ?? `status:${check.status}`,
    reason,
  }));
}

/** The standard rejection when a patch did not remove every planned line. */
export function deletionCoverageRejection(
  symbols: string[],
  files: string[],
  deletion: ReceiptDeletionCoverage,
): ReceiptRejection {
  return {
    symbols,
    files,
    check: "deletion-coverage",
    signature: deletion.verdict,
    reason: `planned ${deletion.plannedLines} line(s), removed ${deletion.removedLines}, retained ${deletion.retainedLines}`,
  };
}

export function subsetBatch(snapshot: Snapshot, batch: BatchLike, symbols: string[], id: string): BatchLike {
  const files = [...new Set(symbols
    .map((symbol) => snapshot.symbols.find((candidate) => candidate.key === symbol)?.file)
    .filter((file): file is string => Boolean(file)))];
  const lines = symbols.reduce((total, symbol) => total + (snapshot.symbols.find((candidate) => candidate.key === symbol)?.lines ?? 1), 0);
  return { id, symbols, files: files.length > 0 ? files : batch.files, lines };
}

export async function bisectBatch(
  workingRoot: string,
  snapshot: Snapshot,
  batch: BatchLike,
  checks: ShrikeConfig["checks"],
  baseline: Baseline,
  checksEnabled: boolean,
  timeoutMs?: number,
): Promise<{ status: string; rejected: string[]; compared: ComparedCheck[]; reason: string }> {
  const bisectChecks = timeoutMs === undefined
    ? checks
    : checks.map((check) => ({ ...check, timeoutMs: Math.min(check.timeoutMs ?? 600_000, timeoutMs) }));
  const units: BisectUnit[] = batch.symbols
    .map((symbol) => ({ id: symbol, files: [snapshot.symbols.find((candidate) => candidate.key === symbol)?.file ?? ""] }))
    .filter((unit) => unit.files[0] !== "");
  let lastCompared: ComparedCheck[] = [];
  let lastReason = "";
  const result = await bisectFailure(units, async (subset) => {
    restoreAll(workingRoot);
    try {
      const subsetSymbols = subset.map((unit) => unit.id);
      if (process.env.SHRIKE_HOST !== "node") {
        try {
          const verified = await requestEngine<{ linesRemoved: number; results: CheckResult[] }>("verifyBatch", {
            root: workingRoot,
            snapshot,
            symbols: subsetSymbols,
            wholeFiles: [],
            checks: bisectChecks,
            selectedCheck: null,
            measure: false,
          });
          if (verified.linesRemoved === 0 || !checksEnabled) return true;
          lastCompared = compareChecks(verified.results, baseline);
          const blocking = blockingChecks(lastCompared);
          if (blocking.length > 0) lastReason = blocking.map((check) => check.name).join(", ");
          return blocking.length === 0;
        } catch {
          // Fall through to the TS apply + checks path below.
        }
      }
      const lines = await applySymbols(workingRoot, snapshot, subsetSymbols);
      if (lines === 0 || !checksEnabled) return true;
      const after = await runChecks(bisectChecks, { cwd: workingRoot });
      lastCompared = compareChecks(after, baseline);
      const blocking = blockingChecks(lastCompared);
      if (blocking.length > 0) lastReason = blocking.map((check) => check.name).join(", ");
      return blocking.length === 0;
    } finally {
      restoreAll(workingRoot);
    }
  }, { maxAttempts: 16 });
  return { status: result.status, rejected: result.rejected.map((unit) => unit.id), compared: lastCompared, reason: result.reason || lastReason || "check regression" };
}
export function parseTier(value: string | undefined, fallback: VerificationTier): VerificationTier {
  if (value === undefined) return fallback;
  if (value === "fast" || value === "standard" || value === "full") return value;
  throw new UsageError(`invalid check tier: ${value}; expected fast, standard, or full`);
}

export { compareText } from "./report/format.ts";

/** Join checks to their baseline and classify them. Shared by every action. */
export function compareChecks(checks: CheckResult[], baseline: Baseline): ComparedCheck[] {
  return checks.map((check) => {
    const base = baseline.checks.find((candidate) => candidate.name === check.name);
    return {
      ...check,
      baselineStatus: base?.status ?? "missing",
      baselineSignature: base?.signature ?? null,
      classification: classifyCheck(check, base),
    };
  });
}

/** Typecheck first, then alphabetical; the same order in every action. */
export function orderedChecks(checks: CheckSpec[]): CheckSpec[] {
  const rank = (name: string): number =>
    name === "typecheck" || name === "type-check" || name === "tsc" ? 0 : 1;
  return [...checks].sort((left, right) =>
    rank(left.name) - rank(right.name) || compareText(left.name, right.name));
}

export interface CurrentStateReceipt {
  root: string;
  head: string;
  graphHash: string;
  batchId: string;
  action: string;
  symbols: string[];
  files: string[];
  linesRemoved: number;
  patchPath: string;
  checks: ComparedCheck[];
  outcome: string;
  rejected: ReceiptRejection[];
  deletionCoverage?: ReceiptDeletionCoverage;
  evidence: ReceiptEvidence[];
  gaps: ReceiptGap[];
}

/**
 * The receipt envelope for a current-state action. Delta cleanup uses
 * `makeReceipt`; every explicit action (`--deps`, `--members`, `--css`,
 * `--flags`, `--branches`, ...) uses this one so their receipts stay identical
 * apart from the action-specific fields.
 */
export function makeCurrentStateReceipt(input: CurrentStateReceipt) {
  const hash = input.graphHash.replace(/^blake3:/, "");
  return buildReceipt({
    tool: { name: "shrike", version: VERSION },
    base: { ref: "HEAD", commit: input.head, graphHash: input.graphHash },
    head: { commit: input.head, graphHash: input.graphHash, dirty: false },
    plan: { id: input.batchId, hash: `sha256:${hash}` },
    batch: {
      id: input.batchId,
      action: input.action,
      symbols: input.symbols,
      files: input.files,
      linesRemoved: input.linesRemoved,
      patches: [relative(input.root, input.patchPath)],
    },
    checks: toReceiptChecks(input.checks, { root: input.root }),
    outcome: input.outcome as never,
    rejected: input.rejected,
    policy: {
      entryPolicy: "local",
      maxSymbols: Math.max(50, input.symbols.length),
      maxFiles: Math.max(10, input.files.length),
      allowOversized: false,
    },
    environment: captureEnvironment({ packageManager: detectPackageManager(input.root) }),
    ...(input.deletionCoverage ? { deletionCoverage: input.deletionCoverage } : {}),
    evidence: input.evidence,
    gaps: input.gaps,
  });
}

export interface CurrentStateActionInput {
  root: string;
  head: string;
  graphHash: string;
  config: ShrikeConfig;
  branch: string;
  batchId: string;
  action: string;
  symbols: string[];
  files: string[];
  checks: CheckSpec[];
  planned: PlannedSpan[];
  /**
   * `files` for whole-file actions with no planned line spans. It stays
   * fail-closed: a removed line outside these files is a rejection.
   */
  coverage?: "planned" | "files";
  /** Apply the action inside the worktree and return the removed line count. */
  apply: (workingRoot: string) => number;
  evidence: ReceiptEvidence[];
  gaps: ReceiptGap[];
  rejectionReason: string;
  commitMessage: string;
  /** Run inside the worktree after apply; may add action-specific rejections. */
  afterApply?: (workingRoot: string) =>
    | ReceiptRejection[]
    | AfterApplyResult
    | Promise<ReceiptRejection[] | AfterApplyResult>;
}

export interface AfterApplyResult {
  rejections: ReceiptRejection[];
  /** Checks produced after apply, placed before or after the configured ones. */
  prependChecks?: ComparedCheck[];
  checks?: ComparedCheck[];
}

export interface CurrentStateActionResult {
  outcome: string;
  receiptPath: string;
  compared: ComparedCheck[];
  rejected: ReceiptRejection[];
  deletion: ReceiptDeletionCoverage;
  linesRemoved: number;
}

/**
 * Worktree → baseline → apply → checks → coverage → receipt → keep/revert.
 *
 * Every current-state action uses this one orchestration. Commands own flag
 * validation, analysis, removal extraction, their evidence/gaps, and their JSON
 * or human summary; they do not re-implement the verification sequence.
 */
export async function runCurrentStateAction(
  input: CurrentStateActionInput,
): Promise<CurrentStateActionResult> {
  const worktree = createBranchWorktree(input.root, input.branch, input.head);
  const workingRoot = worktree.directory;
  try {
    const baseline = await loadOrCaptureBaseline(
      input.root, workingRoot, input.head, input.checks, input.config,
    );
    const linesRemoved = input.apply(workingRoot);
    const patchPath = writePatch(input.root, workingRoot, input.batchId);
    const fileScope = input.coverage === "files"
      ? new Set(input.files.map((file) => file.replace(/\\/g, "/")))
      : undefined;
    const deletion = measureDeletion(readFileSync(patchPath, "utf8"), input.planned, fileScope);
    let compared = compareChecks(
      await runChecks(input.checks.map((check) => ({ ...check, cwd: workingRoot })), {
        cwd: workingRoot,
      }),
      baseline,
    );
    const rejected = rejectionsFor(
      input.symbols, input.files, blockingChecks(compared), input.rejectionReason,
    );
    if (deletion.verdict !== "complete") {
      rejected.push(deletionCoverageRejection(input.symbols, input.files, deletion));
    }
    const afterApply = await input.afterApply?.(workingRoot);
    if (afterApply !== undefined) {
      const result = Array.isArray(afterApply) ? { rejections: afterApply } : afterApply;
      rejected.push(...result.rejections);
      if (result.prependChecks?.length || result.checks?.length) {
        compared = [
          ...(result.prependChecks ?? []),
          ...compared,
          ...(result.checks ?? []),
        ];
      }
    }
    const outcome = rejected.length === 0 ? "verified" : "rejected";
    const receipt = makeCurrentStateReceipt({
      root: input.root,
      head: input.head,
      graphHash: input.graphHash,
      batchId: input.batchId,
      action: input.action,
      symbols: input.symbols,
      files: input.files,
      linesRemoved,
      patchPath,
      checks: compared,
      outcome,
      rejected,
      deletionCoverage: input.coverage === "files" ? undefined : deletion,
      evidence: input.evidence,
      gaps: input.gaps,
    });
    const receiptPath = writeReceipt(input.root, receipt);
    if (outcome === "rejected") restoreAll(workingRoot);
    else commitAll(workingRoot, input.commitMessage);
    return { outcome, receiptPath, compared, rejected, deletion, linesRemoved };
  } catch (error) {
    try { restoreAll(workingRoot); } catch { /* best effort */ }
    throw error;
  } finally {
    worktree.cleanup();
  }
}
