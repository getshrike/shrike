import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { booleanFlag, rejectUnknownFlags, stringFlag, type ParsedArgs } from "../args.ts";
import { cacheDirectory, CONFIG_FILES, loadConfig, engineConfig, type ShrikeConfig, type VerificationTier } from "../config.ts";
import { writeScaffoldedConfig } from "./basic.ts";
import { VERSION } from "../version.ts";
import { requestEngine } from "../engine.ts";
import { CliError, ExitCode, RevertFailedError, UsageError } from "../errors.ts";
import { formatCount, writeHuman, writeJson, writeStderr } from "../output.ts";
import { writeRecoverySnapshot, type RecoveryReference } from "../recovery.ts";
import { commitAll, configOnlyDirty, createBranchWorktree, ensureBranch, isDirty, linkWorktreeDependencies, listRemotes, pullRequestBase, remoteRefArgs, restoreAll, type WorktreeEnvironment } from "../git.ts";
import {
  classifyCheck, detectPackageManager, detectRepositoryChecks, isUnverified, measureDeletion, onlyStaticChecks, readPackageScripts,
  runChecks, selectTests, selectedTestCheck,
  type CheckResult, type ComparedCheck, type PlannedSpan,
} from "@shrike/verifier";
import {
  captureEnvironment, readReceipt, renderPrBody, renderReceiptComment, writeReceipt,
  type ReceiptDeletionCoverage, type ReceiptRemovalAssertion, type ReceiptRejection,
} from "@shrike/receipts";
import { analyze, analyzePair, toReceiptBuild, type AnalysisPair } from "../session.ts";
import { storePlan } from "../plan-store.ts";
import { holdUndeclaredFiles } from "../current-state.ts";
import { loadOrCaptureBaseline } from "../baseline.ts";
import {
  bisectBatch, blockingChecks, compareChecks, deletionCoverageRejection, makeReceipt, parseTier, rejectionsFor,
  subsetBatch, type BatchLike,
} from "../receipts.ts";
import { applySymbols, applySymbolsDetailed, contentLineCount, writePatch } from "../apply.ts";
import { createRemovalAssertion } from "../assertion.ts";
import { renderPlan } from "../render.ts";
import { countRealSymbols } from "../report/metrics.ts";
import type { Plan, Snapshot } from "../cli-types.ts";

export interface CleanupPreparation {
  pair: AnalysisPair;
  plan: Plan;
  snapshot: Snapshot;
  /** Whole files this cleanup may delete, constrained to the current batch. */
  wholeFiles?: ReadonlySet<string>;
}

export interface CleanupOptions {
  command: "prune" | "clean";
  /** Present only for current-state cleanup; added to the JSON output. */
  scope?: "current";
  extraFlags?: string[];
  prepare(input: {
    root: string;
    args: ParsedArgs;
    config: ShrikeConfig;
    tier: VerificationTier;
  }): Promise<CleanupPreparation>;
}

/** True when `root` looks like the Shrike monorepo itself. */
export function isOwnRepoRoot(root: string): boolean {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const name = typeof manifest === "object" && manifest !== null && "name" in manifest
      ? manifest.name
      : undefined;
    return (name === "getshrike" || name === "shrike-monorepo")
      && existsSync(join(root, "packages", "cli", "package.json"));
  } catch {
    return false;
  }
}

export async function pruneCommand(root: string, args: ParsedArgs): Promise<number> {
  return branchCleanupCommand(root, args, "prune");
}

export async function branchCleanupCommand(
  root: string,
  args: ParsedArgs,
  command: "prune" | "clean",
): Promise<number> {
  return runCleanup(root, args, {
    command,
    extraFlags: ["with", "build"],
    prepare: async ({ root: repository, args: parsed, config, tier }) => {
      const pair = await analyzePair(repository, parsed, {
        allowDirty: config.verification.allowDirty,
        extraFlags: ["pr", "verify", "receipt", "session", "with", "build"],
      });
      const withValue = stringFlag(parsed, "with");
      const { isCleanupAnalysis, CLEANUP_ANALYSES, isSurfaceAnalysis } = await import("../cleanup.ts");
      if (withValue !== undefined && !isCleanupAnalysis(withValue)) {
        throw new UsageError(
          `invalid --with value: ${withValue}; expected ${CLEANUP_ANALYSES.join(", ")}`,
        );
      }
      if (isSurfaceAnalysis(withValue)) {
        throw new UsageError(
          `${withValue} is a current-state surface action; use \`shrike clean --with ${withValue}\``,
        );
      }
      if (withValue === "dupes") {
        throw new UsageError(
          "dupes merges only through the verifier; use `shrike clean --with dupes --merge-patch <file>`",
        );
      }
      if (withValue === "routes") {
        throw new UsageError(
          "routes are report-only; use `shrike report --with routes` or `shrike plan --with routes`",
        );
      }
      if (withValue !== undefined) {
        const { projectCleanupForRoot, gateCleanupInputs } = await import("../cleanup.ts");
        const { projection } = await projectCleanupForRoot(
          repository,
          pair.head,
          config,
          withValue,
          stringFlag(parsed, "build"),
        );
        const gate = gateCleanupInputs(pair.head, projection);
        const blocked = new Set(gate.blocked);
        const hidden = new Set(gate.hidden);
        pair.delta.newlyDead = pair.delta.newlyDead.filter(
          (item) => !blocked.has(item.symbol) && !hidden.has(item.symbol),
        );
        pair.delta.newlyDeadFiles = pair.delta.newlyDeadFiles.filter(
          (file) => !blocked.has(file) && !hidden.has(file),
        );
      }
      const plan = await requestEngine<Plan>("plan", {
        snapshot: pair.head,
        delta: pair.delta,
        config: engineConfig(config),
      });
      storePlan(repository, pair, plan, tier);
      return { pair, plan, snapshot: pair.head };
    },
  });
}

/** Say when the checks that passed never loaded the code. */
function writeCheckStrength(checks: ReadonlyArray<{ name: string }>): void {
  if (!onlyStaticChecks(checks)) return;
  writeHuman(
    `Shrike: ${checks.map((check) => check.name).join(" and ")} passed, but nothing built or ran the project. ` +
    "Build it or run its tests before merging, or add a build or test check.",
  );
}

/** Say which unused files the run leaves in place, and why. */
function writeHeldFiles(files: readonly string[]): void {
  if (files.length === 0) return;
  const shown = files.slice(0, 5).join(", ");
  const more = files.length > 5 ? `, +${files.length - 5} more` : "";
  writeHuman(
    `Shrike: left ${formatCount(files.length, "unused file")} in place (${shown}${more}); they declare nothing, so passing checks cannot show they are unused.`,
  );
}

export async function runCleanup(
  root: string,
  args: ParsedArgs,
  options: CleanupOptions,
): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "base", "help", "allow-dirty", "pr", "in-place", "verify", "receipt",
    "dry-run", "no-checks", "build", "require-build-evidence", "run-build",
    "build-command", "no-client-boundary-leaks", "tier", "timeout", "allow-root", "session", "routes",
    "accept-baseline-failures",
    ...(options.extraFlags ?? []),
  ]);
  if (booleanFlag(args, "routes")) {
    throw new UsageError(
      "routes are report-only; use `shrike report --with routes` or `shrike plan --with routes`",
    );
  }
  if (booleanFlag(args, "no-checks")) {
    throw new UsageError("--no-checks is not supported: a verified deletion requires at least one project check");
  }
  // A wrong-root invocation once ran this tool's own check suite against the
  // Shrike repository and rewrote its node_modules links. Refuse that root
  // shape explicitly; --allow-root is the deliberate override.
  if (!booleanFlag(args, "allow-root") && isOwnRepoRoot(root)) {
    throw new UsageError(`refusing to run ${options.command} in the Shrike repository itself (resolved root ${root}); cd to the target project or pass --allow-root`);
  }
  // Auto-scaffold on first mutating clean: with no config file present,
  // write the same scaffold `init` would (discovered checks included) so
  // agents skip the init → edit → commit detour. Config-only dirtiness is
  // accepted by the gates below, and dry-runs stay read-only. Never
  // scaffold when no checks are discoverable: the run refuses below, and
  // a refused run must leave the working tree untouched.
  if (
    !booleanFlag(args, "dry-run")
    && !CONFIG_FILES.some((name) => existsSync(join(root, name)))
    && detectRepositoryChecks(root, { tier: "standard" }).length > 0
  ) {
    writeScaffoldedConfig(root);
  }
  const config = await loadConfig(root);
  const allowDirty = booleanFlag(args, "allow-dirty") || config.verification.allowDirty;
  if (isDirty(root) && !configOnlyDirty(root) && !allowDirty) {
    throw new UsageError(`${options.command} requires a clean working tree (commit or stash your changes first — an edited shrike.config.ts alone is fine — or pass --allow-dirty)`);
  }
  const tier = parseTier(stringFlag(args, "tier"), config.verification.tier);
  const timeoutFlag = stringFlag(args, "timeout");
  const batchTimeoutMs = timeoutFlag === undefined ? undefined : Number.parseInt(timeoutFlag, 10);
  if (timeoutFlag !== undefined && (!Number.isFinite(batchTimeoutMs) || (batchTimeoutMs ?? 0) <= 0)) {
    throw new UsageError("--timeout expects a positive millisecond value");
  }
  // Rust host path: the engine executes the whole clean loop (prepare,
  // worktree, baseline, batches, bisect, commits, receipts) in one call.
  // Eligible only for the plain worktree flow; anything richer (build
  // evidence, removal assertions, --with analyses, session, in-place, --pr)
  // keeps the TS loop below. Pre-flight engine errors fall through to it —
  // the op contract is that errors before the first commit are safe to retry.
  const dirtyNow = isDirty(root);
  const rustLoopEligible = process.env.SHRIKE_HOST !== "node"
    && !booleanFlag(args, "dry-run")
    && !booleanFlag(args, "pr")
    && !booleanFlag(args, "in-place")
    && !booleanFlag(args, "session")
    && config.verification.mode === "worktree"
    && (!dirtyNow || configOnlyDirty(root))
    && !config.cleanup.requireRemovalAssertion
    && stringFlag(args, "build") === undefined
    && !config.build.evidence
    && !config.build.requireEvidence
    && !booleanFlag(args, "run-build")
    && !booleanFlag(args, "require-build-evidence")
    && !booleanFlag(args, "build-command")
    && stringFlag(args, "with") === undefined;
  if (rustLoopEligible) {
    const checks = config.checks.length > 0 ? config.checks : detectRepositoryChecks(root, { tier });
    if (checks.length === 0) {
      throw new CliError(
        ExitCode.COULD_NOT_RUN,
        "no-checks",
        "no verification checks were found; configure checks or add typecheck/lint/test scripts",
      );
    }
    try {
      const out = await requestEngine<{
        plan: Plan;
        outcome: string;
        receipts: string[];
        branch: string | null;
        worktree: string | null;
        verifiedSymbols: number;
        rejectedBatches: number;
        checks: string[];
        exitCode: number;
        error: string | null;
        recovery: { snapshotPath: string; restoreCommand: string } | null;
        quarantined: Array<{ kind: string; batchId: string; symbols: string[]; reason: string; checks: string[] }>;
        humanLines: string[];
        heldFiles?: string[];
      }>("cleanLoop", {
        root,
        config: engineConfig(config),
        cacheDir: cacheDirectory(root, config),
        scope: options.scope === "current" ? "current" : "branch",
        baseRef: stringFlag(args, "base") ?? null,
        dirty: dirtyNow,
        checks,
        timeoutMs: batchTimeoutMs ?? null,
        acceptBaselineFailures: booleanFlag(args, "accept-baseline-failures"),
        tier,
        branchPrefix: config.pr.branchPrefix,
        baselinePath: config.verification.baselinePath,
        environment: captureEnvironment({ packageManager: detectPackageManager(root) }),
        toolVersion: VERSION,
      });
      const relativizedReceipts = out.receipts.map((path) => relative(root, path)).sort();
      if (booleanFlag(args, "json")) {
        const output: Record<string, unknown> = out.plan.batches.length === 0 && options.scope !== "current"
          ? { plan: out.plan, outcome: out.outcome }
          : {
              plan: out.plan,
              outcome: out.outcome,
              receipts: relativizedReceipts,
              branch: out.branch,
              worktree: out.worktree ? relative(root, out.worktree) : null,
              verifiedSymbols: out.verifiedSymbols,
              rejectedBatches: out.rejectedBatches,
              checks: out.checks,
            };
        if (options.scope === "current" && out.plan.batches.length > 0) output.scope = "current";
        else if (options.scope === "current") output.scope = "current";
        if (out.worktree && out.branch) output.next = [`git switch ${out.branch}`];
        if (out.heldFiles?.length) output.heldFiles = out.heldFiles;
        if (out.error) output.error = out.error;
        if (out.recovery) output.recovery = out.recovery;
        writeJson(output);
        return out.exitCode;
      }
      writeHeldFiles(out.heldFiles ?? []);
      for (const line of out.humanLines) writeHuman(line);
      if (out.exitCode === 5) {
        writeStderr(`Shrike: ${out.error ?? "revert failed"}`);
        if (out.recovery) writeStderr(`Restore with: ${out.recovery.restoreCommand}`);
        return out.exitCode;
      }
      if (out.exitCode === 4 && out.error) {
        throw new CliError(ExitCode.COULD_NOT_RUN, "clean-loop", out.error);
      }
      writeHuman(`Shrike: ${formatCount(out.verifiedSymbols, "symbol")} verified on ${out.branch}.`);
      if (out.verifiedSymbols > 0) writeCheckStrength(checks);
      if (out.worktree) writeHuman(`Worktree: ${out.worktree}`);
      if (relativizedReceipts.length > 0) {
        writeHuman(`Receipts: ${relativizedReceipts.join(", ")} (${formatCount(relativizedReceipts.length, "batch", "batches")})`);
      }
      if (out.rejectedBatches > 0) writeHuman(`Rejected batches: ${out.rejectedBatches}; changes were reverted.`);
      if (options.command === "clean") {
        writeHuman("Next:");
        const first = relativizedReceipts[0];
        if (first) writeHuman(`  npx getshrike receipt ${first.split("/").at(-1)?.replace(/\.json$/, "") ?? ""}`);
        if (out.worktree) writeHuman(`  git switch ${out.branch}`);
        writeHuman(`  gh pr create --draft --head ${out.branch}`);
      } else {
        writeHuman(`Open a draft PR with: gh pr create --draft --head ${out.branch}`);
      }
      return out.exitCode;
    } catch (error) {
      if (error instanceof CliError && error.code === "clean-loop") throw error;
      // Pre-flight engine failure: fall through to the TS loop.
    }
  }
  const prepared = await options.prepare({ root, args, config, tier });
  const { pair, plan, snapshot } = prepared;
  const heldFiles = options.scope === "current" ? holdUndeclaredFiles(plan, snapshot) : [];
  if (!booleanFlag(args, "json") && !booleanFlag(args, "quiet")) writeHeldFiles(heldFiles);
  const wholeFiles = prepared.wholeFiles ?? new Set<string>();
  const receiptBuild = toReceiptBuild(pair.build);
  const make = (
    batch: BatchLike,
    checks: ComparedCheck[],
    outcome: string,
    patchPath: string,
    rejected: ReceiptRejection[] = [],
    recovery?: RecoveryReference,
    deletionCoverage?: ReceiptDeletionCoverage,
    removalAssertion?: ReceiptRemovalAssertion,
  ) => makeReceipt(root, pair, plan, batch, checks, outcome, patchPath, rejected, recovery, receiptBuild, deletionCoverage, removalAssertion);
  pair.cleanup();
  const current = options.scope === "current";
  const branch = `${config.pr.branchPrefix}-${plan.id.replace(/^plan_/, "")}`;
  const emit = (value: Record<string, unknown>): void => {
    const output: Record<string, unknown> = { ...value };
    if (current) output.scope = "current";
    if (heldFiles.length > 0) output.heldFiles = heldFiles;
    if (Array.isArray(value.receipts)) {
      output.receipts = (value.receipts as string[]).map((path) => relative(root, path)).sort();
    }
    if (typeof value.worktree === "string") {
      output.worktree = relative(root, value.worktree);
      if (typeof value.branch === "string") output.next = [`git switch ${value.branch}`];
    }
    writeJson(output);
  };
  const relativeReceipts = (paths: readonly string[]): string[] =>
    paths.map((path) => relative(root, path)).sort();
  const dryRun = booleanFlag(args, "dry-run");
  if (plan.batches.length === 0) {
    // A dry run is the read-only equivalent of `plan`, so emit the plan
    // itself. A real prune reports its verification outcome alongside it.
    if (booleanFlag(args, "json")) {
      if (dryRun) writeJson(plan);
      else if (current) emit({ plan, outcome: "clean", receipts: [], branch, worktree: null });
      else writeJson({ plan, outcome: "clean" });
    } else if (dryRun) renderPlan(plan);
    else writeHuman("Shrike: no deletions to verify.");
    return ExitCode.OK;
  }
  if (dryRun) {
    if (booleanFlag(args, "json")) writeJson(plan);
    else renderPlan(plan);
    return ExitCode.FINDINGS;
  }
  const useWorktree = config.verification.mode === "worktree" && !booleanFlag(args, "in-place");
  if (pair.dirty && useWorktree && !configOnlyDirty(root)) {
    throw new UsageError("worktree verification requires a clean tree; commit or stash your changes first, or use --in-place with --allow-dirty");
  }
  const acceptBaselineFailures = booleanFlag(args, "accept-baseline-failures");
  const worktree = useWorktree ? createBranchWorktree(root, branch, pair.headCommit) : null;
  if (worktree) {
    let environment: WorktreeEnvironment;
    try {
      environment = linkWorktreeDependencies(root, worktree.directory);
    } catch (error) {
      worktree.cleanup();
      throw error;
    }
    if (!environment.ready) {
      worktree.cleanup();
      throw new CliError(
        ExitCode.COULD_NOT_RUN,
        "worktree-environment",
        `verification worktree is not ready: ${environment.reason ?? "unknown environment error"}`,
      );
    }
  }
  const workingRoot = worktree?.directory ?? root;
  const worktreeDirectory = worktree?.directory ?? null;
  let activeBatch: BatchLike | null = null;
  let activeCompared: ComparedCheck[] = [];
  let activePatch = "";
  let activeRecovery: RecoveryReference | null = null;
  try {
    if (!useWorktree) ensureBranch(root, branch);
    const checks = config.checks.length > 0 ? config.checks : detectRepositoryChecks(workingRoot, { tier });
    if (checks.length === 0) {
      throw new CliError(
        ExitCode.COULD_NOT_RUN,
        "no-checks",
        "no verification checks were found; configure checks or add typecheck/lint/test scripts",
      );
    }
    const baseline = await loadOrCaptureBaseline(root, workingRoot, pair.headCommit, checks, config);
    const checksEnabled = true;
    let outcome: string = "verified";
    let hadRejection = false;
    let rejectedBatches = 0;
    let verifiedSymbols = 0;
    if (!booleanFlag(args, "json") && !booleanFlag(args, "quiet")) {
      writeHuman(`Shrike: root ${root}; checks: ${checks.map((check) => check.name).join(", ")}`);
    }
    const receipts: string[] = [];

    const compare = async (): Promise<ComparedCheck[]> =>
      compareChecks(await runChecks(checks, { cwd: workingRoot }), baseline);
    const measurePatch = async (patchPath: string, planned: PlannedSpan[]): Promise<ReceiptDeletionCoverage> => {
      const patch = readFileSync(join(root, patchPath), "utf8");
      if (process.env.SHRIKE_HOST !== "node") {
        try {
          return await requestEngine<ReceiptDeletionCoverage>("measureDeletion", { patch, planned });
        } catch {
          // Older engine without the op: measure in-process below.
        }
      }
      return measureDeletion(patch, planned);
    };
    const quarantineHint = (symbols: string[]): string => {
      const shown = symbols.slice(0, 5).join(", ");
      const more = symbols.length > 5 ? `, +${symbols.length - 5} more` : "";
      const first = symbols[0] ?? "";
      return `  Quarantined: ${shown}${more}. Inspect with \`shrike explain ${first}\`; suppress with // shrike-ignore-next-line unused-export -- <reason> above the declaration.`;
    };
    const restore = (): void => {
      try {
        restoreAll(workingRoot);
      } catch (error) {
        throw new RevertFailedError(
          `could not restore ${workingRoot}: ${error instanceof Error ? error.message : String(error)}`,
          activeRecovery?.snapshotPath,
        );
      }
      if (process.env.SHRIKE_TEST_FAIL_REVERT === "1") {
        throw new RevertFailedError(
          "forced revert failure (SHRIKE_TEST_FAIL_REVERT=1)",
          activeRecovery?.snapshotPath,
        );
      }
      const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: workingRoot, encoding: "utf8" })
        .split("\n")
        .filter((line) => line.trim().length > 0 && !line.slice(3).startsWith(".shrike/"));
      if (dirty.length > 0) {
        throw new RevertFailedError(
          `working tree is dirty after revert: ${dirty.slice(0, 5).join(", ")}`,
          activeRecovery?.snapshotPath,
        );
      }
    };
    let snapshotCache: { head: string; snapshot: Snapshot } | null = null;
    const restoreAndAnalyze = async (): Promise<Snapshot> => {
      restore();
      // Batching plans spans against the tree at plan time. Each committed
      // batch advances HEAD, so a file that contributes symbols to more than
      // one batch (a barrel, or a file whose declarations are split by
      // re-export edges) has moved by the next batch. Re-analyze the restored
      // tree so every edit uses current byte offsets and line numbers — but
      // only when HEAD moved: rejected batches restore the same tree, and
      // re-analyzing it per batch dominated clean time on large repos.
      if (useWorktree) {
        const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workingRoot, encoding: "utf8" }).trim();
        if (snapshotCache?.head === head) return snapshotCache.snapshot;
        const snapshot = await analyze(workingRoot, config);
        snapshotCache = { head, snapshot };
        return snapshot;
      }
      return analyze(workingRoot, config);
    };
    const applyAndCompare = async (symbols: string[], batch: BatchLike): Promise<{ compared: ComparedCheck[]; blocking: ComparedCheck[]; lines: number; planned: PlannedSpan[]; selectedTests?: string[]; coverage?: ReceiptDeletionCoverage }> => {
      const currentSnapshot = await restoreAndAnalyze();
      const batchWholeFiles = batch.files.filter((file) => wholeFiles.has(file));
      let planned: PlannedSpan[] = symbols.flatMap((key) => {
        const symbol = currentSnapshot.symbols.find((candidate) => candidate.key === key);
        if (!symbol) return [];
        const startLine = Math.max(1, symbol.span.line);
        const declaredEnd = symbol.span.endLine ?? 0;
        const endLine = declaredEnd >= startLine
          ? declaredEnd
          : startLine + Math.max(1, symbol.lines) - 1;
        return [{ file: symbol.file, startLine, endLine }];
      });
      for (const file of batchWholeFiles) {
        const record = currentSnapshot.files.find((candidate) => candidate.path === file);
        if (!record) continue;
        let lines = record.lines;
        try {
          lines = contentLineCount(readFileSync(join(workingRoot, file), "utf8"));
        } catch {
          // A missing file was already handled by applySymbols.
        }
        planned.push({ file, startLine: 1, endLine: Math.max(1, lines) });
      }
      // `applySymbols` also deletes a file when every one of its symbols is in
      // the batch. Those lines are in scope even though no single symbol span
      // covers them (the import lines are the common example).
      const deleting = new Set(symbols);
      const live = new Set(currentSnapshot.live ?? []);
      const symbolsByFile = new Map<string, string[]>();
      for (const symbol of currentSnapshot.symbols) {
        const list = symbolsByFile.get(symbol.file) ?? [];
        list.push(symbol.key);
        symbolsByFile.set(symbol.file, list);
      }
      for (const [file, keys] of symbolsByFile) {
        if (batchWholeFiles.includes(file)) continue;
        const fileSymbols = keys.filter((key) => !key.endsWith("#__module__"));
        if (fileSymbols.length === 0 || !fileSymbols.every((key) => deleting.has(key))) continue;
        if (live.has(`${file}#__module__`)) continue;
        const record = currentSnapshot.files.find((candidate) => candidate.path === file);
        if (!record || record.publicApi || record.generated || record.parseStatus !== "ok") continue;
        let lines = record.lines;
        try {
          lines = contentLineCount(readFileSync(join(workingRoot, file), "utf8"));
        } catch {
          // A missing file was already handled by applySymbols.
        }
        planned.push({ file, startLine: 1, endLine: Math.max(1, lines) });
      }
      // Rust host path: apply + checks + coverage in one engine call. The
      // TS path below remains the fallback (SHRIKE_HOST=node, or an older
      // engine without the op). Engine writes are staged all-or-nothing, so
      // falling through after an engine error cannot double-apply.
      if (process.env.SHRIKE_HOST !== "node") {
        try {
          const selected = selectTests(currentSnapshot, symbols);
          const selection = selectedTestCheck(
            workingRoot,
            readPackageScripts(workingRoot).test,
            selected,
          );
          const verified = await requestEngine<{
            linesRemoved: number;
            plannedSpans: PlannedSpan[];
            selected: CheckResult | null;
            results: CheckResult[];
            coverage: ReceiptDeletionCoverage | null;
          }>("verifyBatch", {
            root: workingRoot,
            snapshot: currentSnapshot,
            symbols,
            wholeFiles: batchWholeFiles,
            checks,
            selectedCheck: selection.status === "ran" ? selection.check : null,
            measure: true,
          });
          const vLines = verified.linesRemoved;
          const vPlanned = verified.plannedSpans?.length ? verified.plannedSpans : planned;
          if (!checksEnabled || vLines === 0) {
            return { compared: [], blocking: [], lines: vLines, planned: vPlanned };
          }
          if (verified.selected) {
            const check: ComparedCheck = {
              ...verified.selected,
              baselineStatus: "missing",
              baselineSignature: null,
              classification: classifyCheck(verified.selected, undefined),
            };
            if (check.classification !== "pass") {
              return {
                compared: [check],
                blocking: blockingChecks([check]),
                lines: vLines,
                planned: vPlanned,
                selectedTests: selected,
              };
            }
            const compared = compareChecks(verified.results, baseline);
            return {
              compared: [check, ...compared],
              blocking: blockingChecks(compared),
              lines: vLines,
              planned: vPlanned,
              selectedTests: selected,
              coverage: verified.coverage ?? undefined,
            };
          }
          const compared = compareChecks(verified.results, baseline);
          return {
            compared,
            blocking: blockingChecks(compared),
            lines: vLines,
            planned: vPlanned,
            selectedTests: selected,
            coverage: verified.coverage ?? undefined,
          };
        } catch {
          // Fall through to the TS execution path below.
        }
      }
      const appliedBatch = await applySymbolsDetailed(workingRoot, currentSnapshot, symbols, { wholeFiles: batchWholeFiles });
      const lines = appliedBatch.linesRemoved;
      // Prefer the planner's exact edit spans (leading comments and void
      // reads removed with a declaration are in scope); the symbol-span
      // computation above remains the fallback for older engines.
      if (appliedBatch.plannedSpans.length > 0) planned = appliedBatch.plannedSpans;
      if (!checksEnabled || lines === 0) {
        return { compared: [], blocking: [], lines, planned };
      }
      // Run the selected tests first. A failure here rejects the batch without
      // paying for the full suite; a pass still runs every configured check.
      const selected = selectTests(currentSnapshot, symbols);
      const selection = selectedTestCheck(
        workingRoot,
        readPackageScripts(workingRoot).test,
        selected,
      );
      if (selection.status === "ran") {
        const [result] = await runChecks([selection.check], { cwd: workingRoot });
        const check: ComparedCheck | undefined = result
          ? {
              ...result,
              baselineStatus: "missing",
              baselineSignature: null,
              classification: classifyCheck(result, undefined),
            }
          : undefined;
        if (check === undefined || check.classification !== "pass") {
          const compared = check ? [check] : [];
          return {
            compared,
            blocking: blockingChecks(compared),
            lines,
            planned,
            selectedTests: selected,
          };
        }
        const compared = await compare();
        return {
          compared: [check, ...compared],
          blocking: blockingChecks(compared),
          lines,
          planned,
          selectedTests: selected,
        };
      }
      const compared = await compare();
      return {
        compared,
        blocking: blockingChecks(compared),
        lines,
        planned,
        selectedTests: selected,
      };
    };
    const snapshotBatch = (batch: BatchLike): void => {
      activeBatch = batch;
      activeRecovery = writeRecoverySnapshot(root, pair.headCommit, batch.files);
    };
    const unverifiedChecks = (checks: ComparedCheck[]): ComparedCheck[] =>
      checks.filter((check) => check.required && isUnverified(check.classification));
    const unverifiedOutcome = (checks: ComparedCheck[]): "known-failure" | "skipped" =>
      checks.some((check) => check.classification === "known-failure") ? "known-failure" : "skipped";
    const unverifiedRejections = (
      batch: BatchLike,
      checks: ComparedCheck[],
    ): ReceiptRejection[] => checks.map((check) => ({
      symbols: batch.symbols,
      files: batch.files,
      check: check.name,
      signature: check.signature ?? `status:${check.status}`,
      reason: check.classification === "known-failure"
        ? "the check was already failing at the baseline, so the deletion was not verified"
        : "the check did not run, so the deletion was not verified",
    }));
    const runAssertion = async (
      working: string,
      batchId: string,
      symbols: string[],
      compared: ComparedCheck[],
    ): Promise<{ check: ComparedCheck; reference: ReceiptRemovalAssertion }> => {
      const reference = createRemovalAssertion(working, batchId, symbols);
      const [result] = await runChecks([{
        name: "removal-assertion",
        command: reference.command,
        cwd: working,
        timeoutMs: 30_000,
        required: true,
      }], { cwd: working });
      const check: ComparedCheck = result
        ? {
            ...result,
            baselineStatus: "missing",
            baselineSignature: null,
            classification: classifyCheck(result, undefined),
          }
        : {
            name: "removal-assertion",
            command: reference.command,
            status: "error",
            exitCode: null,
            durationMs: 0,
            output: "removal assertion did not run",
            signature: "sha256:assertion-missing",
            timedOut: false,
            reruns: 0,
            flaky: false,
            required: true,
            baselineStatus: "missing",
            baselineSignature: null,
            classification: "error",
          };
      void compared;
      return { check, reference };
    };

    try {
      for (const batch of plan.batches) {
        snapshotBatch(batch);
        const applied = await applyAndCompare(batch.symbols, batch);
        activeCompared = applied.compared;
        activePatch = writePatch(root, workingRoot, batch.id);
        if (applied.lines === 0) continue;
        const deletion = applied.coverage ?? await measurePatch(activePatch, applied.planned);
        if (deletion.verdict !== "complete") {
          restore();
          const receipt = make(
            { ...batch, lines: applied.lines },
            applied.compared,
            "rejected",
            activePatch,
            [deletionCoverageRejection(batch.symbols, batch.files, deletion)],
            undefined,
            deletion,
          );
          receipts.push(writeReceipt(root, receipt));
          hadRejection = true;
          rejectedBatches += 1;
          outcome = "rejected";
          if (!booleanFlag(args, "json")) {
            writeHuman(`Shrike: rejected ${batch.id} (${deletion.verdict}: ${deletion.retainedLines} planned line(s) retained).`);
          }
          continue;
        }
        if (applied.blocking.length === 0) {
          const unverified = unverifiedChecks(applied.compared);
          if (unverified.length > 0 && !acceptBaselineFailures) {
            restore();
            const downgraded = unverifiedOutcome(unverified);
            const receipt = make(
              { ...batch, lines: applied.lines },
              applied.compared,
              downgraded,
              activePatch,
              unverifiedRejections(batch, unverified),
              undefined,
              deletion,
            );
            receipts.push(writeReceipt(root, receipt));
            hadRejection = true;
            rejectedBatches += 1;
            outcome = downgraded;
            if (!booleanFlag(args, "json")) {
              writeHuman(
                `Shrike: rejected ${batch.id} (${downgraded}: ${unverified.map((check) => check.name).join(", ")}); changes reverted.`,
              );
            }
            continue;
          }
          const assertion = config.cleanup.requireRemovalAssertion
            ? await runAssertion(workingRoot, batch.id, batch.symbols, applied.compared)
            : null;
          if (assertion && assertion.check.classification !== "pass") {
            restore();
            const receipt = make({ ...batch, lines: applied.lines }, [...applied.compared, assertion.check], "rejected", activePatch, [{
              symbols: batch.symbols,
              files: batch.files,
              check: "removal-assertion",
              signature: "assertion-failed",
              reason: "the removed declaration is still present after the edit",
            }], undefined, deletion, assertion.reference);
            receipts.push(writeReceipt(root, receipt));
            hadRejection = true;
            rejectedBatches += 1;
            outcome = "rejected";
            continue;
          }
          commitAll(workingRoot, `shrike: remove ${formatCount(countRealSymbols(batch.symbols), "dead symbol")} (${batch.id})`);
          verifiedSymbols += countRealSymbols(batch.symbols);
          const committedOutcome = unverified.length > 0 ? unverifiedOutcome(unverified) : "verified";
          if (committedOutcome !== "verified") outcome = committedOutcome;
          const receipt = make({ ...batch, lines: applied.lines }, assertion ? [...applied.compared, assertion.check] : applied.compared, committedOutcome, activePatch, unverified.length > 0 ? unverifiedRejections(batch, unverified) : [], undefined, deletion, assertion?.reference);
          receipts.push(writeReceipt(root, receipt));
          if (!booleanFlag(args, "quiet") && !booleanFlag(args, "json")) {
            if (unverified.length > 0) {
              writeHuman(`Shrike: committed ${batch.id} with unverified checks accepted (${unverified.map((check) => check.name).join(", ")}).`);
            } else {
              writeHuman(`Verified ${batch.id}: ${countRealSymbols(batch.symbols)} symbols, ${batch.files.length} files.`);
            }
          }
          continue;
        }

        // The batch regressed. Bisect by independent units before giving up.
        const bisectSnapshot = await restoreAndAnalyze();
        const bisection = await bisectBatch(workingRoot, bisectSnapshot, batch, checks, baseline, checksEnabled, batchTimeoutMs);
        if (bisection.status === "inconclusive") {
          // One unbisectable batch must not abandon the run: quarantine it
          // with an error receipt and continue with the remaining batches.
          // The final exit code still reports the failure (hadRejection).
          restore();
          const receipt = make({ ...batch, lines: applied.lines }, bisection.compared.length > 0 ? bisection.compared : applied.compared, "error", activePatch, rejectionsFor(batch.symbols, batch.files, applied.blocking, bisection.reason));
          receipts.push(writeReceipt(root, receipt));
          hadRejection = true;
          rejectedBatches += 1;
          outcome = "error";
          if (!booleanFlag(args, "json")) {
            writeHuman(`Shrike: batch ${batch.id} could not be bisected (${bisection.reason}); skipped, continuing with remaining batches.`);
            writeHuman(quarantineHint(batch.symbols));
          }
          continue;
        }
        if (bisection.status === "pass") {
          // The full batch passed on a rerun: the original failure was flaky.
          const retry = await applyAndCompare(batch.symbols, batch);
          const retryUnverified = unverifiedChecks(retry.compared);
          if (retry.blocking.length === 0 && retryUnverified.length > 0 && !acceptBaselineFailures) {
            restore();
            const downgraded = unverifiedOutcome(retryUnverified);
            const receipt = make({ ...batch, lines: retry.lines }, retry.compared, downgraded, activePatch, unverifiedRejections(batch, retryUnverified));
            receipts.push(writeReceipt(root, receipt));
            hadRejection = true;
            rejectedBatches += 1;
            outcome = downgraded;
            continue;
          }
          if (retry.blocking.length === 0) {
            activeCompared = retry.compared;
            const retryPatch = writePatch(root, workingRoot, batch.id);
            activePatch = retryPatch;
            const retryDeletion = retry.coverage ?? await measurePatch(retryPatch, retry.planned);
            if (retryDeletion.verdict !== "complete") {
              restore();
              const receipt = make({ ...batch, lines: retry.lines }, retry.compared, "rejected", retryPatch, [deletionCoverageRejection(batch.symbols, batch.files, retryDeletion)], undefined, retryDeletion);
              receipts.push(writeReceipt(root, receipt));
              hadRejection = true;
              rejectedBatches += 1;
              outcome = "rejected";
              continue;
            }
            commitAll(workingRoot, `shrike: remove ${formatCount(countRealSymbols(batch.symbols), "dead symbol")} (${batch.id})`);
            verifiedSymbols += countRealSymbols(batch.symbols);
            const retryOutcome = retryUnverified.length > 0 ? unverifiedOutcome(retryUnverified) : "flaky";
            if (retryOutcome === "known-failure" || retryOutcome === "skipped") outcome = retryOutcome;
            const receipt = make({ ...batch, lines: retry.lines }, retry.compared, retryOutcome, retryPatch, retryUnverified.length > 0 ? unverifiedRejections(batch, retryUnverified) : [], undefined, retryDeletion);
            receipts.push(writeReceipt(root, receipt));
            if (!booleanFlag(args, "quiet") && !booleanFlag(args, "json")) writeHuman(`Verified ${batch.id} (flaky on first attempt).`);
            continue;
          }
          restore();
        }
        if (bisection.status === "interaction-failure" || bisection.rejected.length === 0 || bisection.rejected.length === batch.symbols.length) {
          const receipt = make({ ...batch, lines: applied.lines }, applied.compared, bisection.status === "interaction-failure" ? "interaction-failure" : "rejected", activePatch, rejectionsFor(batch.symbols, batch.files, applied.blocking, bisection.reason));
          receipts.push(writeReceipt(root, receipt));
          hadRejection = true;
          rejectedBatches += 1;
          outcome = bisection.status === "interaction-failure" ? "interaction-failure" : "rejected";
          if (!booleanFlag(args, "json")) {
            writeHuman(`Shrike: batch ${batch.id} rejected (${bisection.reason}); changes reverted.`);
            writeHuman(quarantineHint(batch.symbols));
          }
          continue;
        }

        // Re-run the culprit alone so its rejection carries the exact check and signature.
        const culprit = bisection.rejected;
        const culpritBatch = subsetBatch(snapshot, batch, culprit, `${batch.id}-rejected`);
        const culpritRun = await applyAndCompare(culprit, culpritBatch);
        activeCompared = culpritRun.compared;
        const culpritPatch = writePatch(root, workingRoot, `${batch.id}-rejected`);
        activePatch = culpritPatch;
        restore();
        const rejectedReceipt = make({ ...culpritBatch, lines: culpritRun.lines }, culpritRun.compared, "rejected", culpritPatch, rejectionsFor(culprit, culpritBatch.files, culpritRun.blocking, bisection.reason));
        receipts.push(writeReceipt(root, rejectedReceipt));
        hadRejection = true;
        rejectedBatches += 1;
        outcome = "rejected";
        if (!booleanFlag(args, "json")) {
          writeHuman(`Shrike: rejected ${formatCount(culprit.length, "symbol")} from ${batch.id} (${culpritRun.blocking.map((check) => check.name).join(", ")}).`);
          writeHuman(quarantineHint(culprit));
        }

        const remainder = batch.symbols.filter((symbol) => !culprit.includes(symbol));
        if (remainder.length === 0) continue;
        snapshotBatch(batch);
        const remainderRun = await applyAndCompare(remainder, batch);
        activeCompared = remainderRun.compared;
        const remainderUnverified = unverifiedChecks(remainderRun.compared);
        if (remainderRun.blocking.length > 0 || (remainderUnverified.length > 0 && !acceptBaselineFailures)) {
          restore();
          const remainderOutcome = remainderRun.blocking.length > 0
            ? "rejected"
            : unverifiedOutcome(remainderUnverified);
          const remainderRejections = remainderRun.blocking.length > 0
            ? rejectionsFor(batch.symbols, batch.files, remainderRun.blocking, "remainder failed after bisection")
            : unverifiedRejections(batch, remainderUnverified);
          const wholeReceipt = make({ ...batch, lines: remainderRun.lines }, remainderRun.compared, remainderOutcome, activePatch, remainderRejections);
          receipts.push(writeReceipt(root, wholeReceipt));
          hadRejection = true;
          rejectedBatches += 1;
          outcome = remainderOutcome;
          continue;
        }
        const remainderBatch = subsetBatch(snapshot, batch, remainder, `${batch.id}-verified`);
        const remainderPatch = writePatch(root, workingRoot, remainderBatch.id);
        activePatch = remainderPatch;
        const remainderDeletion = remainderRun.coverage ?? await measurePatch(remainderPatch, remainderRun.planned);
        if (remainderDeletion.verdict !== "complete") {
          restore();
          const rejectedRemainder = make({ ...remainderBatch, lines: remainderRun.lines }, remainderRun.compared, "rejected", remainderPatch, [deletionCoverageRejection(remainderBatch.symbols, remainderBatch.files, remainderDeletion)], undefined, remainderDeletion);
          receipts.push(writeReceipt(root, rejectedRemainder));
          hadRejection = true;
          rejectedBatches += 1;
          outcome = "rejected";
          continue;
        }
        commitAll(workingRoot, `shrike: remove ${formatCount(countRealSymbols(remainder), "dead symbol")} (${batch.id})`);
        verifiedSymbols += countRealSymbols(remainder);
        const remainderOutcome = remainderUnverified.length > 0 ? unverifiedOutcome(remainderUnverified) : "verified";
        if (remainderOutcome !== "verified") outcome = remainderOutcome;
        const verifiedReceipt = make({ ...remainderBatch, lines: remainderRun.lines }, remainderRun.compared, remainderOutcome, remainderPatch, remainderUnverified.length > 0 ? unverifiedRejections(remainderBatch, remainderUnverified) : [], undefined, remainderDeletion);
        receipts.push(writeReceipt(root, verifiedReceipt));
        if (!booleanFlag(args, "quiet") && !booleanFlag(args, "json")) writeHuman(`Verified ${countRealSymbols(remainder)} of ${countRealSymbols(batch.symbols)} symbols from ${batch.id}.`);
      }
    } catch (error) {
      if (!(error instanceof RevertFailedError)) throw error;
      const recovery = activeRecovery ?? {
        snapshotPath: "",
        restoreCommand: "inspect the worktree and restore it from git",
      };
      let receiptPath: string | null = null;
      if (activeBatch) {
        try {
          const receipt = make(activeBatch, activeCompared, "revert-failed", activePatch, [], recovery);
          receiptPath = writeReceipt(root, receipt);
          receipts.push(receiptPath);
        } catch (receiptError) {
          writeStderr(`Could not write revert-failed receipt: ${receiptError instanceof Error ? receiptError.message : String(receiptError)}`);
        }
      }
      const message = `revert failed; recovery snapshot: ${recovery.snapshotPath || "unavailable"}`;
      if (booleanFlag(args, "json")) {
        emit({ plan, outcome: "revert-failed", receipts, branch, worktree: worktreeDirectory, recovery, error: message });
      } else {
        writeStderr(`Shrike: ${message}`);
        if (recovery.snapshotPath) writeStderr(`Restore with: ${recovery.restoreCommand}`);
      }
      return ExitCode.REVERT_FAILED;
    }
    let pullRequest: string | null = null;
    if (booleanFlag(args, "pr") && verifiedSymbols === 0) {
      // A cleanup PR with zero verified deletions would present the parent
      // change's own diff as "cleanup". Never open one; say why instead.
      writeStderr(
        "Shrike: no batches verified; not opening a cleanup PR. " +
        "Receipts record the rejected batches and their blocking checks.",
      );
      if (booleanFlag(args, "json")) emit({ plan, outcome, receipts, branch, worktree: worktreeDirectory, verifiedSymbols, rejectedBatches, checks: checks.map((check) => check.name) });
      return hadRejection ? ExitCode.VERIFICATION_FAILED : ExitCode.COULD_NOT_RUN;
    }
    if (booleanFlag(args, "pr")) {
      pullRequest = openPullRequest(root, branch, plan, receipts, config);
      if (!pullRequest) {
        if (booleanFlag(args, "json")) emit({ plan, outcome, receipts, branch, worktree: worktreeDirectory, verifiedSymbols, rejectedBatches, checks: checks.map((check) => check.name) });
        return ExitCode.COULD_NOT_RUN;
      }
    }
    if (booleanFlag(args, "json")) emit({ plan, outcome, receipts, branch, worktree: worktreeDirectory, verifiedSymbols, rejectedBatches, checks: checks.map((check) => check.name) });
    else if (options.command === "clean") {
      writeHuman(`Shrike: ${formatCount(verifiedSymbols, "symbol")} verified on ${branch}.`);
      if (verifiedSymbols > 0) writeCheckStrength(checks);
      if (worktreeDirectory) writeHuman(`Worktree: ${worktreeDirectory}`);
      if (receipts.length > 0) {
        writeHuman(`Receipts: ${relativeReceipts(receipts).join(", ")} (${formatCount(receipts.length, "batch", "batches")})`);
      }
      if (hadRejection) writeHuman(`Rejected batches: ${rejectedBatches}; changes were reverted.`);
      writeHuman("Next:");
      if (receipts.length > 0) {
        const first = receipts[0];
        if (first) writeHuman(`  npx getshrike receipt ${first.split("/").at(-1)?.replace(/\.json$/, "") ?? ""}`);
      }
      if (worktreeDirectory) writeHuman(`  git switch ${branch}`);
      if (pullRequest) writeHuman(`  Pull request: ${pullRequest}`);
      else writeHuman(`  gh pr create --draft --head ${branch}`);
    } else {
      writeHuman(`Shrike: ${formatCount(verifiedSymbols, "symbol")} verified on ${branch}.`);
      if (verifiedSymbols > 0) writeCheckStrength(checks);
      if (worktreeDirectory) writeHuman(`Worktree: ${worktreeDirectory}`);
      if (pullRequest) writeHuman(pullRequest);
      else if (!booleanFlag(args, "pr")) writeHuman(`Open a draft PR with: gh pr create --draft --head ${branch}`);
    }
    return hadRejection ? ExitCode.VERIFICATION_FAILED : ExitCode.OK;
  } finally {
    worktree?.cleanup();
  }
}
export function openPullRequest(
  root: string,
  branch: string,
  plan: Plan,
  receiptPaths: string[],
  config: ShrikeConfig,
): string | null {
  const base = pullRequestBase(config.pr.base ?? plan.base.ref ?? "main", listRemotes(root));
  const receipts = receiptPaths.map((path) => readReceipt(path));
  const batches = receipts.map((receipt) => ({
    id: receipt.batch.id,
    symbols: countRealSymbols(receipt.batch.symbols),
    files: receipt.batch.files.length,
    lines: receipt.batch.linesRemoved,
    outcome: receipt.outcome,
    checks: receipt.checks.map((check) => `${check.name}:${check.classification ?? check.status}`).join(", "),
  }));
  const rejected = receipts.flatMap((receipt) => receipt.rejected.map((item) => ({
    symbols: item.symbols,
    check: item.check ?? "unknown",
    reason: item.reason ?? "regression",
  })));
  const body = renderPrBody({
    planId: plan.id,
    branch,
    baseRef: base,
    headCommit: plan.head.commit,
    orphanDelta: plan.totals.symbols,
    batches,
    rejected,
    receipts,
    staticChecksOnly: onlyStaticChecks(receipts.flatMap((receipt) => receipt.checks)),
  });
  const title = config.pr.title === "Shrike: verified cleanup"
    ? `Shrike: remove ${formatCount(plan.totals.symbols, "dead symbol")}`
    : config.pr.title;
  // A remote-tracking ref can outlive a deleted branch, so ask the remote
  // instead of trusting `origin/<branch>`.
  const remote = spawnSync("git", remoteRefArgs("ls-remote", ["--heads"], branch), { cwd: root, encoding: "utf8" });
  const remoteExists = remote.status === 0 && remote.stdout.trim().length > 0;
  if (remoteExists) {
    const fetched = spawnSync("git", remoteRefArgs("fetch", ["--quiet"], branch), { cwd: root, encoding: "utf8" });
    if (fetched.status !== 0) {
      writeStderr(`Could not fetch origin/${branch}; refusing to force-push. Push manually after review.`);
      return null;
    }
    const ancestor = spawnSync("git", ["merge-base", "--is-ancestor", "FETCH_HEAD", "HEAD"], { cwd: root, encoding: "utf8" });
    if (ancestor.status !== 0) {
      writeStderr(`Remote branch ${branch} diverged; refusing to force-push. Push manually after review.`);
      return null;
    }
  }
  const draft = config.pr.draft ? ["--draft"] : [];
  const push = spawnSync("git", remoteRefArgs("push", ["-u"], branch), { cwd: root, encoding: "utf8" });
  if (push.status !== 0) {
    const detail = (push.stderr ?? "").trim();
    writeStderr(`Could not push ${branch}${detail ? `: ${detail}` : ""}; open the PR manually: gh pr create ${draft.join(" ")} --head ${branch} --base ${base}`);
    return null;
  }
  const gh = spawnSync(
    "gh",
    ["pr", "create", ...draft, "--head", branch, "--base", base, "--title", title, "--body", body],
    { cwd: root, encoding: "utf8" },
  );
  if (gh.status !== 0) {
    const detail = (gh.stderr ?? "").trim() || (gh.error?.message ?? "");
    writeStderr(`gh pr create failed${detail ? `: ${detail}` : ""}; open the PR manually: gh pr create ${draft.join(" ")} --head ${branch} --base ${base}`);
    return null;
  }
  const url = gh.stdout.trim();
  if (config.pr.labels.length > 0) {
    for (const label of config.pr.labels) {
      // `gh pr edit --add-label` fails when the label does not exist yet;
      // create-or-update it first so a fresh repository needs no manual setup.
      spawnSync("gh", ["label", "create", label, "--force"], { cwd: root, encoding: "utf8" });
      const result = spawnSync("gh", ["pr", "edit", url, "--add-label", label], { cwd: root, encoding: "utf8" });
      if (result.status !== 0) writeStderr(`Could not add label ${label} to ${url}.`);
    }
  }
  if (!config.pr.commentReceipt) return url;
  for (const receipt of receipts) {
    const comment = spawnSync("gh", ["pr", "comment", url, "--body", renderReceiptComment(receipt)], { cwd: root, encoding: "utf8" });
    if (comment.status !== 0) writeStderr(`Could not post receipt ${receipt.id} to the PR.`);
  }
  return url;
}
