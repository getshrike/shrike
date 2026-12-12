import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  booleanFlag, rejectUnknownFlags, stringFlag, type ParsedArgs,
} from "./args.ts";
import { loadConfig, engineConfig, cacheDirectory, type ShrikeConfig } from "./config.ts";
import { requestEngine } from "./engine.ts";
import { EngineUnavailableError, ExitCode, UsageError, CliError } from "./errors.ts";
import { writeStderr } from "./output.ts";
import {
  configOnlyDirty, createWorktree, headCommit, isDirty, mergeBase, resolveDefaultBase, type Worktree,
} from "./git.ts";
import { EMPTY_BUILD_HASH, loadBuildEvidence } from "./build.ts";
import type { ReceiptBuild } from "@shrike/receipts";
import type {
  AnalyzeResult, BuildEvidenceInfo, BuildJoinResult, DeltaReport, Snapshot, SnapshotHandle,
} from "./cli-types.ts";

interface AnalyzedSnapshot {
  snapshot: Snapshot;
  /** Cache handle the engine can reload instead of receiving inline JSON. */
  handle: SnapshotHandle | null;
  /** True when the snapshot omits the graph and must not be sent inline. */
  lean: boolean;
}

async function analyzeCommit(
  root: string,
  config: ShrikeConfig,
  commit: string,
  lean: boolean,
): Promise<AnalyzedSnapshot> {
  const cacheDir = cacheDirectory(root, config);
  const result = await requestEngine<AnalyzeResult>("analyze", {
    root,
    config: engineConfig(config),
    cacheDir,
    gitCommit: commit,
    includeGraph: !lean,
  });
  return {
    snapshot: result.snapshot,
    handle: result.snapshotKey ? { cacheDir, key: result.snapshotKey } : null,
    lean,
  };
}

async function analyzeWithHandle(
  root: string,
  config: ShrikeConfig,
  lean: boolean,
): Promise<AnalyzedSnapshot> {
  const cacheDir = cacheDirectory(root, config);
  const result = await requestEngine<AnalyzeResult>("analyze", {
    root,
    config: engineConfig(config),
    cacheDir,
    includeGraph: !lean,
  });
  return {
    snapshot: result.snapshot,
    handle: result.snapshotKey ? { cacheDir, key: result.snapshotKey } : null,
    lean,
  };
}

export async function analyze(root: string, config: ShrikeConfig): Promise<Snapshot> {
  return (await analyzeWithHandle(root, config, false)).snapshot;
}

/**
 * Compute a delta from cache handles when either snapshot is persisted.
 *
 * Each side is chosen independently: build evidence can augment the head
 * snapshot in memory, so that side falls back to inline JSON while the base
 * still uses its cache handle.
 *
 * A cache eviction between analyze and delta is recoverable: both snapshots
 * are still in memory, so a retryable `snapshot_error` falls back to the
 * inline payload that older engines already accept.
 */
async function computeDelta(
  base: AnalyzedSnapshot,
  head: AnalyzedSnapshot,
  meta: {
    baseRef: string;
    baseCommit: string;
    headCommit: string;
    dirty: boolean;
  },
  lean: boolean,
): Promise<DeltaReport> {
  if (base.handle !== null || head.handle !== null) {
    const payload = {
      ...(base.handle !== null
        ? { baseSnapshotKey: base.handle }
        : { baseSnapshot: base.snapshot }),
      ...(head.handle !== null
        ? { headSnapshotKey: head.handle }
        : { headSnapshot: head.snapshot }),
      ...meta,
    };
    try {
      return await requestEngine<DeltaReport>("delta", payload);
    } catch (error) {
      // A lean snapshot has no edges, so retransmitting it inline would
      // produce a meaningless delta. Only a full snapshot may fall back.
      if (
        lean ||
        !(error instanceof EngineUnavailableError && error.engineCode === "snapshot_error")
      ) {
        throw error;
      }
    }
  }
  return await requestEngine<DeltaReport>("delta", {
    baseSnapshot: base.snapshot,
    headSnapshot: head.snapshot,
    ...meta,
  });
}

export interface AnalysisPair {
  base: Snapshot;
  head: Snapshot;
  delta: DeltaReport;
  baseRef: string;
  baseCommit: string;
  headCommit: string;
  dirty: boolean;
  build: BuildEvidenceInfo | null;
  /** Repository root, or the fallback worktree when `baseObjects` is false. */
  baseDirectory: string;
  /** True when base sources come from the Git object database. */
  baseObjects: boolean;
  cleanup: () => void;
}

export interface AnalyzePairOptions {
  allowDirty?: boolean;
  /**
   * Ask the engine for the candidate-only projection. `delta` only needs
   * candidate symbols and their files, so it can avoid transferring the full
   * graph for both snapshots.
   */
  lean?: boolean;
  /** Flags owned by the calling command that the shared validation must accept. */
  extraFlags?: string[];
}

export async function analyzePair(
  root: string,
  args: ParsedArgs,
  options: AnalyzePairOptions = {},
): Promise<AnalysisPair> {
  rejectUnknownFlags(args, [
    "json", "base", "help", "allow-dirty", "quiet", "build", "require-build-evidence",
    "run-build", "build-command", "no-client-boundary-leaks", "tier", "in-place",
    // `prune --dry-run` computes a plan without touching the tree; the flag is
    // owned by prune but must survive this shared validation.
    "dry-run",
    // `prune` owns the explicit known-failure override; the shared analysis
    // validation accepts it so the command can decide after the baseline run.
    "accept-baseline-failures",
    ...(options.extraFlags ?? []),
  ]);
  const config = await loadConfig(root);
  // Build evidence augments a full snapshot, so a request that can load it
  // must keep the graph even when the command only prints a delta.
  const buildRequested = stringFlag(args, "build") !== undefined
    || booleanFlag(args, "run-build")
    || booleanFlag(args, "require-build-evidence")
    || config.build.evidence
    || config.build.requireEvidence;
  const lean = options.lean === true && !buildRequested;
  const baseRef = resolveDefaultBase(root, stringFlag(args, "base"));
  const baseCommit = mergeBase(root, baseRef);
  const head = headCommit(root);
  const dirty = isDirty(root);
  if (dirty && !configOnlyDirty(root) && !(booleanFlag(args, "allow-dirty") || options.allowDirty)) {
    throw new UsageError("working tree is dirty; commit, stash, or pass --allow-dirty");
  }
  let worktree: Worktree | null = null;
  try {
    let base: AnalyzedSnapshot;
    let baseRoot = root;
    let baseFromCommit = true;
    try {
      base = await analyzeCommit(root, config, baseCommit, lean);
    } catch (error) {
      if (!missingGitObjects(error)) throw error;
      // A shallow or promisor clone may lack tree or blob objects. Only then
      // create a temporary worktree so Git can materialize the revision.
      writeStderr(
        "shrike: base commit objects are unavailable; analyzing a temporary worktree instead",
      );
      worktree = createWorktree(root, baseCommit, "base");
      baseRoot = worktree.directory;
      baseFromCommit = false;
      base = await analyzeWithHandle(baseRoot, config, lean);
    }
    let headInfo = await analyzeWithHandle(root, config, lean);
    // Lean snapshots cannot be sent inline because they omit edges. If either
    // cache handle was unavailable, redo both sides with the full graph so
    // delta can still run from handles or from the inline fallback.
    if (lean && (base.handle === null || headInfo.handle === null)) {
      base = baseFromCommit
        ? await analyzeCommit(root, config, baseCommit, false)
        : await analyzeWithHandle(baseRoot, config, false);
      headInfo = await analyzeWithHandle(root, config, false);
    }
    const headSnapshot = headInfo.snapshot;
    const build = await attachBuildEvidence(root, headSnapshot, args, config);
    if (build?.join.status === "full" || build?.join.status === "partial") {
      // `attachBuildEvidence` mutated the in-memory head snapshot. Its cache
      // handle still points at the pre-augmentation graph, so send that side
      // inline while the base keeps its handle.
      headInfo.handle = null;
    }
    const delta = await computeDelta(base, headInfo, {
      baseRef, baseCommit, headCommit: head, dirty,
    }, base.lean || headInfo.lean);
    return {
      base: base.snapshot,
      head: headSnapshot,
      delta,
      baseRef,
      baseCommit,
      headCommit: head,
      dirty,
      build,
      baseDirectory: worktree?.directory ?? root,
      baseObjects: worktree === null,
      cleanup: worktree?.cleanup ?? (() => {}),
    };
  } catch (error) {
    worktree?.cleanup();
    throw error;
  }
}

function missingGitObjects(error: unknown): boolean {
  return error instanceof EngineUnavailableError && error.engineCode === "git_objects_missing";
}

/**
 * Base source text for suppression comparison. Reads the commit tree when the
 * base came from the object database, and the fallback worktree otherwise.
 */
export async function baseSourceTexts(
  pair: AnalysisPair,
  files: readonly string[],
): Promise<Map<string, string>> {
  const paths = [...new Set(files)].sort();
  const sources = new Map<string, string>();
  if (pair.baseObjects) {
    const result = await requestEngine<{ sources: Record<string, string> }>("sources", {
      root: pair.baseDirectory,
      gitCommit: pair.baseCommit,
      paths,
    });
    for (const [path, source] of Object.entries(result.sources)) {
      sources.set(path, source);
    }
    return sources;
  }
  for (const path of paths) {
    try {
      sources.set(path, readFileSync(join(pair.baseDirectory, path), "utf8"));
    } catch {
      // A missing base file has no suppressions.
    }
  }
  return sources;
}

/** Guard request that reads base sources from whichever store produced the pair. */
export function guardPayload(pair: AnalysisPair, root: string): Record<string, unknown> {
  return {
    baseRoot: pair.baseDirectory,
    headRoot: root,
    baseSnapshot: pair.base,
    headSnapshot: pair.head,
    ...(pair.baseObjects ? { gitCommit: pair.baseCommit } : {}),
  };
}

export async function attachBuildEvidence(
  root: string,
  head: Snapshot,
  args: ParsedArgs,
  config: ShrikeConfig,
): Promise<BuildEvidenceInfo | null> {
  const explicit =
    stringFlag(args, "build") ?? (config.build.evidence ? config.build.snapshot : undefined);
  const required = booleanFlag(args, "require-build-evidence") || config.build.requireEvidence;
  const loaded = loadBuildEvidence(root, explicit, {
    runBuild: booleanFlag(args, "run-build"),
    buildCommand: stringFlag(args, "build-command"),
  });
  if (loaded.error) {
    throw new CliError(ExitCode.COULD_NOT_RUN, "build-evidence", loaded.error);
  }
  if (loaded.failure && required) {
    throw new CliError(
      ExitCode.COULD_NOT_RUN,
      "build-failed",
      `build evidence is required but the build failed: ${loaded.failure}`,
    );
  }
  // With no evidence file there is nothing to join. Sending the whole graph to
  // `augment-build` anyway re-decodes and rebuilds it just to return an
  // unchanged snapshot with status "none", which dominates a warm delta.
  if (loaded.path === null && loaded.failure === null) {
    if (required) {
      throw new CliError(
        ExitCode.COULD_NOT_RUN,
        "build-evidence-required",
        "build evidence is required but status is none",
      );
    }
    return null;
  }
  if (booleanFlag(args, "no-client-boundary-leaks")) {
    loaded.evidence.clientBoundaryLeaks = false;
  }
  const result = await requestEngine<{ snapshot: Snapshot; join: BuildJoinResult }>("augment-build", {
    snapshot: head,
    build: loaded.evidence,
  });
  if (required && !["full", "partial"].includes(result.join.status)) {
    throw new CliError(
      ExitCode.COULD_NOT_RUN,
      "build-evidence-required",
      `build evidence is required but status is ${result.join.status}${loaded.path ? ` (${loaded.path})` : ""}${loaded.failure ? `: ${loaded.failure}` : ""}`,
    );
  }
  // Build evidence can only add liveness. The engine seeds the evidenced
  // modules and follows known edges so their dependencies are not reported dead.
  if (result.join.status === "full" || result.join.status === "partial") {
    Object.assign(head, result.snapshot);
  }
  return { evidence: loaded.evidence, join: result.join, path: loaded.path };
}

export function toReceiptBuild(info: BuildEvidenceInfo | null): ReceiptBuild {
  if (!info) {
    return {
      source: "static",
      snapshotHash: EMPTY_BUILD_HASH,
      version: "unknown",
      status: "absent",
    };
  }
  const status = info.join.status === "none" ? "absent" : info.join.status;
  return {
    source: info.evidence.source || "next analyze export",
    snapshotHash: info.evidence.snapshotHash,
    version: info.evidence.version || "unknown",
    status: status as ReceiptBuild["status"],
  };
}
