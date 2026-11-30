import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import {
  booleanFlag, rejectUnknownFlags, stringFlag, type ParsedArgs,
} from "../args.ts";
import { loadConfig, type ShrikeConfig, type VerificationTier } from "../config.ts";
import {
  analyzeDependencies, loadPackageManifests, type DependencyReport, type UnusedDependency,
} from "../dependencies.ts";
import { ExitCode, UsageError } from "../errors.ts";
import {
  commitAll, createBranchWorktree, headCommit, isDirty, restoreAll,
} from "../git.ts";
import { writePatch } from "../apply.ts";
import { loadOrCaptureBaseline } from "../baseline.ts";
import { analyze } from "../session.ts";
import { writeHuman, writeJson } from "../output.ts";
import { writeReceipt } from "@shrike/receipts";
import {
  blockingChecks, compareChecks, makeCurrentStateReceipt, parseTier, rejectionsFor,
} from "../receipts.ts";
import {
  detectPackageManagerOrNull, detectRepositoryChecks, runChecks,
  type CheckSpec, type PackageManager,
} from "@shrike/verifier";
import { compareText } from "../report/format.ts";

interface PackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface Removal {
  file: string;
  name: string;
  kind: "dependencies" | "devDependencies";
  version: string;
}

interface Move {
  file: string;
  name: string;
  kind: "dependencies" | "devDependencies";
  targetKind: "dependencies" | "devDependencies";
  version: string;
  reason: string;
}

const LOCKFILE_COMMANDS: Record<PackageManager, string> = {
  pnpm: "pnpm install --lockfile-only --ignore-scripts",
  npm: "npm install --package-lock-only --ignore-scripts",
  yarn: "yarn install --mode=update-lockfile",
  bun: "bun install --lockfile-only",
};

function eligible(unused: UnusedDependency): boolean {
  return unused.kind === "dependencies" || unused.kind === "devDependencies";
}

function removalsFor(report: DependencyReport): Removal[] {
  const removals: Removal[] = [];
  for (const pkg of report.packages) {
    for (const unused of pkg.unused) {
      if (!eligible(unused)) continue;
      removals.push({
        file: pkg.directory === "" ? "package.json" : `${pkg.directory}/package.json`,
        name: unused.name,
        kind: unused.kind as Removal["kind"],
        version: unused.version,
      });
    }
  }
  return removals.sort((left, right) =>
    compareText(left.file, right.file) || compareText(left.name, right.name));
}

function removeFromManifests(root: string, removals: Removal[]): void {
  const byFile = new Map<string, Removal[]>();
  for (const removal of removals) {
    const list = byFile.get(removal.file) ?? [];
    list.push(removal);
    byFile.set(removal.file, list);
  }
  for (const [file, entries] of [...byFile].sort(([a], [b]) => compareText(a, b))) {
    const path = join(root, file);
    if (!existsSync(path)) throw new UsageError(`missing manifest ${file}`);
    let parsed: PackageJson;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8")) as PackageJson;
    } catch (error) {
      throw new UsageError(
        `could not parse ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    for (const entry of entries) {
      delete parsed[entry.kind]?.[entry.name];
    }
    writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  }
}

function movesFor(report: DependencyReport): Move[] {
  const moves: Move[] = [];
  for (const pkg of report.packages) {
    for (const misplaced of pkg.misplaced) {
      moves.push({
        file: pkg.directory === "" ? "package.json" : `${pkg.directory}/package.json`,
        name: misplaced.name,
        kind: misplaced.kind,
        targetKind: misplaced.targetKind,
        version: misplaced.version,
        reason: misplaced.reason,
      });
    }
  }
  return moves.sort((left, right) =>
    compareText(left.file, right.file) || compareText(left.name, right.name));
}

function moveInManifests(root: string, moves: Move[]): void {
  const byFile = new Map<string, Move[]>();
  for (const move of moves) {
    const list = byFile.get(move.file) ?? [];
    list.push(move);
    byFile.set(move.file, list);
  }
  for (const [file, entries] of [...byFile].sort(([a], [b]) => compareText(a, b))) {
    const path = join(root, file);
    if (!existsSync(path)) throw new UsageError(`missing manifest ${file}`);
    let parsed: PackageJson;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8")) as PackageJson;
    } catch (error) {
      throw new UsageError(
        `could not parse ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    for (const entry of entries) {
      const source = parsed[entry.kind];
      if (!source || !(entry.name in source)) {
        throw new UsageError(`${file} no longer declares ${entry.name} in ${entry.kind}`);
      }
      const version = source[entry.name] ?? entry.version;
      delete source[entry.name];
      const target = parsed[entry.targetKind] ?? {};
      target[entry.name] = version;
      parsed[entry.targetKind] = target;
    }
    writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  }
}

/**
 * `shrike clean --deps` removes unused prod/dev dependencies in a worktree,
 * regenerates the lockfile with the project's package manager, and runs the
 * configured checks. Peer, optional, workspace, and referenced dependencies
 * never reach this command because the dependency report already excludes them.
 */
export async function depsCleanup(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "help", "deps", "in-place", "allow-dirty", "tier", "dry-run", "quiet",
  ]);
  if (booleanFlag(args, "in-place")) {
    throw new UsageError("--deps always verifies in a worktree; --in-place is not supported");
  }
  const config = await loadConfig(root);
  if (isDirty(root) && !config.verification.allowDirty) {
    throw new UsageError("clean --deps requires a clean working tree");
  }
  const tier: VerificationTier = parseTier(stringFlag(args, "tier"), config.verification.tier);
  const snapshot = await analyze(root, config);
  const report = analyzeDependencies(
    root,
    snapshot,
    config.ignoreDependencies,
    await loadPackageManifests(root),
  );
  const removals = removalsFor(report);
  if (removals.length === 0) {
    if (booleanFlag(args, "json")) {
      writeJson({ scope: "current", action: "remove-dependency", removals: [], outcome: "clean", receipts: [] });
    } else {
      writeHuman("Shrike: no unused dependencies to remove.");
    }
    return ExitCode.OK;
  }
  if (booleanFlag(args, "dry-run")) {
    if (booleanFlag(args, "json")) writeJson({ scope: "current", action: "remove-dependency", removals });
    else {
      writeHuman(`Shrike: ${removals.length} unused dependency removal(s)`);
      for (const removal of removals) writeHuman(`  ${removal.file}  ${removal.name}@${removal.version}  (${removal.kind})`);
    }
    return ExitCode.FINDINGS;
  }

  const manager = detectPackageManagerOrNull(root);
  if (!manager) {
    throw new UsageError(
      "no package manager detected; add a lockfile or packageManager field before removing dependencies",
    );
  }
  const lockfile: CheckSpec = {
    name: "lockfile",
    command: LOCKFILE_COMMANDS[manager],
    cwd: root,
    timeoutMs: 180_000,
    required: true,
  };
  const checks = config.checks.length > 0 ? config.checks : detectRepositoryChecks(root, { tier });
  if (checks.length === 0) {
    throw new UsageError("no verification checks were found; configure checks or add typecheck/lint/test scripts");
  }

  const head = headCommit(root);
  const branch = `${config.pr.branchPrefix}-deps-${snapshot.graphHash.replace(/^blake3:/, "").slice(0, 12)}`;
  const worktree = createBranchWorktree(root, branch, head);
  const workingRoot = worktree.directory;
  const batchId = `batch_deps_${snapshot.graphHash.replace(/^blake3:/, "").slice(0, 12)}`;
  try {
    const baseline = await loadOrCaptureBaseline(root, workingRoot, head, checks, config);
    removeFromManifests(workingRoot, removals);
    const patchPath = writePatch(root, workingRoot, batchId);
    const lockfileCheck: CheckSpec = { ...lockfile, cwd: workingRoot };
    const lockfileResult = await runChecks([lockfileCheck], { cwd: workingRoot });
    const compared = compareChecks(
      await runChecks(checks.map((check) => ({ ...check, cwd: workingRoot })), { cwd: workingRoot }),
      baseline,
    );
    const all = [...compareChecks(lockfileResult, { schemaVersion: "1.0", head, capturedAt: "", checks: [] }), ...compared];
    const blocking = blockingChecks(all);
    const files = [...new Set(removals.map((removal) => removal.file))].sort();
    const symbols = removals.map((removal) => `${removal.file}#${removal.name}`);
    const receipt = makeCurrentStateReceipt({
      root,
      head,
      graphHash: snapshot.graphHash,
      batchId,
      action: "remove-dependency",
      symbols,
      files,
      linesRemoved: removals.length,
      patchPath,
      checks: all,
      outcome: blocking.length === 0 ? "verified" : "rejected",
      rejected: rejectionsFor(symbols, files, blocking, "dependency removal regressed a check"),
      evidence: [],
      gaps: [],
    });
    const receiptPath = writeReceipt(root, receipt);
    if (blocking.length > 0) {
      restoreAll(workingRoot);
      if (booleanFlag(args, "json")) {
        writeJson({ scope: "current", action: "remove-dependency", removals, outcome: "rejected", receipts: [relative(root, receiptPath)] });
      } else {
        writeHuman(`Shrike: dependency removal rejected by ${blocking.map((check) => check.name).join(", ")}; changes reverted.`);
      }
      return ExitCode.FINDINGS;
    }
    commitAll(workingRoot, `shrike: remove ${removals.length} unused dependencies (${batchId})`);
    if (booleanFlag(args, "json")) {
      writeJson({ scope: "current", action: "remove-dependency", removals, outcome: "verified", receipts: [relative(root, receiptPath)] });
    } else {
      writeHuman(`Verified ${batchId}: removed ${removals.length} unused dependencies.`);
    }
    return ExitCode.OK;
  } catch (error) {
    try { restoreAll(workingRoot); } catch { /* best effort */ }
    throw error;
  } finally {
    worktree.cleanup();
  }
}

/**
 * `shrike clean --move-deps` moves dependencies between `dependencies` and
 * `devDependencies`, regenerates the lockfile with the project's package
 * manager, and runs the configured checks. It never removes a package.
 */
export async function moveDepsCleanup(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "help", "move-deps", "in-place", "allow-dirty", "tier", "dry-run", "quiet",
  ]);
  if (booleanFlag(args, "in-place")) {
    throw new UsageError("--move-deps always verifies in a worktree; --in-place is not supported");
  }
  const config = await loadConfig(root);
  if (isDirty(root) && !config.verification.allowDirty) {
    throw new UsageError("clean --move-deps requires a clean working tree");
  }
  const tier: VerificationTier = parseTier(stringFlag(args, "tier"), config.verification.tier);
  const snapshot = await analyze(root, config);
  const report = analyzeDependencies(
    root,
    snapshot,
    config.ignoreDependencies,
    await loadPackageManifests(root),
  );
  const moves = movesFor(report);
  if (moves.length === 0) {
    if (booleanFlag(args, "json")) {
      writeJson({ scope: "current", action: "move-dependency", moves: [], outcome: "clean", receipts: [] });
    } else {
      writeHuman("Shrike: no misplaced dependencies to move.");
    }
    return ExitCode.OK;
  }
  if (booleanFlag(args, "dry-run")) {
    if (booleanFlag(args, "json")) writeJson({ scope: "current", action: "move-dependency", moves });
    else {
      writeHuman(`Shrike: ${moves.length} misplaced dependency move(s)`);
      for (const move of moves) {
        writeHuman(`  ${move.file}  ${move.name}@${move.version}  (${move.kind} -> ${move.targetKind})`);
      }
    }
    return ExitCode.FINDINGS;
  }

  const manager = detectPackageManagerOrNull(root);
  if (!manager) {
    throw new UsageError(
      "no package manager detected; add a lockfile or packageManager field before moving dependencies",
    );
  }
  const lockfile: CheckSpec = {
    name: "lockfile",
    command: LOCKFILE_COMMANDS[manager],
    cwd: root,
    timeoutMs: 180_000,
    required: true,
  };
  const checks = config.checks.length > 0 ? config.checks : detectRepositoryChecks(root, { tier });
  if (checks.length === 0) {
    throw new UsageError("no verification checks were found; configure checks or add typecheck/lint/test scripts");
  }

  const head = headCommit(root);
  const suffix = snapshot.graphHash.replace(/^blake3:/, "").slice(0, 12);
  const branch = `${config.pr.branchPrefix}-move-deps-${suffix}`;
  const worktree = createBranchWorktree(root, branch, head);
  const workingRoot = worktree.directory;
  const batchId = `batch_move_deps_${suffix}`;
  try {
    const baseline = await loadOrCaptureBaseline(root, workingRoot, head, checks, config);
    moveInManifests(workingRoot, moves);
    const patchPath = writePatch(root, workingRoot, batchId);
    const lockfileCheck: CheckSpec = { ...lockfile, cwd: workingRoot };
    const lockfileResult = await runChecks([lockfileCheck], { cwd: workingRoot });
    const compared = compareChecks(
      await runChecks(checks.map((check) => ({ ...check, cwd: workingRoot })), { cwd: workingRoot }),
      baseline,
    );
    const all = [
      ...compareChecks(lockfileResult, { schemaVersion: "1.0", head, capturedAt: "", checks: [] }),
      ...compared,
    ];
    const blocking = blockingChecks(all);
    const files = [...new Set(moves.map((move) => move.file))].sort();
    const symbols = moves.map((move) => `${move.file}#${move.name}`);
    const receipt = makeCurrentStateReceipt({
      root,
      head,
      graphHash: snapshot.graphHash,
      batchId,
      action: "move-dependency",
      symbols,
      files,
      linesRemoved: 0,
      patchPath,
      checks: all,
      outcome: blocking.length === 0 ? "verified" : "rejected",
      rejected: rejectionsFor(symbols, files, blocking, "dependency move regressed a check"),
      evidence: [],
      gaps: [],
    });
    const receiptPath = writeReceipt(root, receipt);
    if (blocking.length > 0) {
      restoreAll(workingRoot);
      if (booleanFlag(args, "json")) {
        writeJson({
          scope: "current",
          action: "move-dependency",
          moves,
          outcome: "rejected",
          receipts: [relative(root, receiptPath)],
        });
      } else {
        writeHuman(`Shrike: dependency move rejected by ${blocking.map((check) => check.name).join(", ")}; changes reverted.`);
      }
      return ExitCode.FINDINGS;
    }
    commitAll(workingRoot, `shrike: move ${moves.length} dependencies (${batchId})`);
    if (booleanFlag(args, "json")) {
      writeJson({
        scope: "current",
        action: "move-dependency",
        moves,
        outcome: "verified",
        receipts: [relative(root, receiptPath)],
      });
    } else {
      writeHuman(`Verified ${batchId}: moved ${moves.length} dependencies.`);
    }
    return ExitCode.OK;
  } catch (error) {
    try { restoreAll(workingRoot); } catch { /* best effort */ }
    throw error;
  } finally {
    worktree.cleanup();
  }
}
