import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { booleanFlag, hasFlag, stringFlag, type ParsedArgs } from "../args.ts";
import { CLEANUP_ANALYSES, isCleanupAnalysis, isSurfaceAnalysis } from "../cleanup.ts";
import { buildCurrentPlan } from "../current-state.ts";
import { isEligibleFile } from "../eligibility.ts";
import { UsageError } from "../errors.ts";
import { git, mergeBase } from "../git.ts";
import { storePlan } from "../plan-store.ts";
import { branchCleanupCommand, runCleanup } from "./prune.ts";
import type { AnalysisPair } from "../session.ts";
import type { DeltaReport } from "../cli-types.ts";

/**
 * `clean` is the public name for the verified cleanup workflow.
 *
 * Without `--all` it is the same implementation as `prune`. With `--all` it
 * plans from the current snapshot and never reads a branch base.
 */
function sessionBase(root: string, args: ParsedArgs): string {
  const explicit = stringFlag(args, "base");
  if (explicit) return explicit;
  const fromEnv = process.env.SHRIKE_SESSION_BASE;
  if (fromEnv) return fromEnv;
  const path = join(root, ".shrike", "session-base");
  if (existsSync(path)) {
    const value = readFileSync(path, "utf8").trim();
    if (value) return value;
  }
  throw new UsageError(
    "clean --session requires --base, SHRIKE_SESSION_BASE, or .shrike/session-base",
  );
}

function sessionChangedFiles(root: string, base: string): Set<string> {
  const comparison = mergeBase(root, base);
  const changed = git(root, ["diff", "--name-only", comparison], true)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(".shrike/"));
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"], true)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(".shrike/"));
  return new Set([...changed, ...untracked].sort());
}

const WITH_VALUES = CLEANUP_ANALYSES;

function cleanupWith(args: ParsedArgs): string | undefined {
  const value = stringFlag(args, "with");
  if (value !== undefined && !isCleanupAnalysis(value)) {
    throw new UsageError(
      `invalid --with value: ${value}; expected ${WITH_VALUES.join(", ")}`,
    );
  }
  return value;
}

export async function cleanCommand(root: string, args: ParsedArgs): Promise<number> {
  const withValue = cleanupWith(args);
  if (isSurfaceAnalysis(withValue)) {
    const { surfaceCleanup } = await import("./surface.ts");
    return surfaceCleanup(root, args, withValue);
  }
  if (withValue === "dupes") {
    const { dupesMergeCleanup } = await import("./dupes-merge.ts");
    return dupesMergeCleanup(root, args);
  }
  if (withValue === "routes" || booleanFlag(args, "routes")) {
    throw new UsageError(
      "routes are report-only; use `shrike report --with routes` or `shrike plan --with routes` and remove the route with a reviewed change",
    );
  }
  const tests = booleanFlag(args, "tests");
  if (tests && withValue !== undefined) {
    throw new UsageError("--tests cannot be combined with --with; dead-test cleanup is its own analysis");
  }
  const analysis = tests ? "dead-tests" : withValue;
  if (
    analysis === "dead-tests" &&
    !booleanFlag(args, "all") &&
    !booleanFlag(args, "session")
  ) {
    throw new UsageError(
      "--tests requires --all or --session; branch cleanup only removes newly dead code",
    );
  }
  if (analysis !== undefined && (
    booleanFlag(args, "flags") ||
    booleanFlag(args, "branches") ||
    booleanFlag(args, "css") ||
    booleanFlag(args, "css-token") ||
    booleanFlag(args, "keyframes") ||
    booleanFlag(args, "font-face") ||
    booleanFlag(args, "members") ||
    booleanFlag(args, "deps") ||
    booleanFlag(args, "move-deps")
  )) {
    throw new UsageError(
      "--with and --tests apply to export and file cleanup; the --flags, --branches, --css, --css-token, --keyframes, --font-face, --members, --deps, and --move-deps actions carry their own evidence",
    );
  }
  // Each action has its own evidence, verifier path, and receipt. Running two
  // in one invocation would silently drop one, so require one at a time.
  const actionFlags = [
    "flags", "branches", "css", "css-token", "keyframes", "font-face", "members", "deps", "move-deps",
  ].filter((name) => booleanFlag(args, name));
  if (actionFlags.length > 1) {
    throw new UsageError(
      `clean runs one action per invocation; got ${actionFlags.map((name) => `--${name}`).join(", ")}`,
    );
  }
  if (booleanFlag(args, "flags") || withValue === "flags") {
    const { flagsCleanup } = await import("./flags.ts");
    return flagsCleanup(root, args);
  }
  if (booleanFlag(args, "branches")) {
    const { branchesCleanup } = await import("./branches.ts");
    return branchesCleanup(root, args);
  }
  if (booleanFlag(args, "css")) {
    const { cssCleanup } = await import("./css.ts");
    return cssCleanup(root, args, "remove-css-class");
  }
  if (booleanFlag(args, "css-token")) {
    const { cssCleanup } = await import("./css.ts");
    return cssCleanup(root, args, "remove-css-token");
  }
  if (booleanFlag(args, "keyframes")) {
    const { cssCleanup } = await import("./css.ts");
    return cssCleanup(root, args, "remove-keyframes");
  }
  if (booleanFlag(args, "font-face")) {
    const { cssCleanup } = await import("./css.ts");
    return cssCleanup(root, args, "remove-font-face");
  }
  if (booleanFlag(args, "members")) {
    const { membersCleanup } = await import("./members.ts");
    return membersCleanup(root, args);
  }
  if (booleanFlag(args, "session")) {
    if (
      booleanFlag(args, "all") ||
      booleanFlag(args, "deps") ||
      booleanFlag(args, "move-deps")
    ) {
      throw new UsageError("--session cannot be combined with --all, --deps, or --move-deps");
    }
    const base = sessionBase(root, args);
    const changedFiles = sessionChangedFiles(root, base);
    return runCleanup(root, args, {
      command: "clean",
      scope: "current",
      extraFlags: ["all", "session", "with", "tests", "build"],
      prepare: async ({ root: repository, args: parsed, config, tier }) => {
        const built = await buildCurrentPlan(repository, config, parsed, changedFiles, analysis);
        const pair: AnalysisPair = {
          base: built.snapshot,
          head: built.snapshot,
          // CurrentDelta carries richer `head` and `batches` shapes than the wire
        // DeltaReport. Consumers of AnalysisPair.delta require the wire type, so
        // the stored synthetic delta is deliberately cast here.
        delta: built.delta as unknown as DeltaReport,
          baseRef: base,
          baseCommit: built.head,
          headCommit: built.head,
          dirty: built.dirty,
          build: built.build,
          baseDirectory: repository,
          baseObjects: false,
          cleanup: () => {},
        };
        storePlan(repository, pair, built.plan, tier);
        const wholeFiles = new Set(
          built.snapshot.unusedFiles.filter((path) => {
            if (!changedFiles.has(path)) return false;
            const file = built.snapshot.files.find((candidate) => candidate.path === path);
            return file !== undefined && isEligibleFile(file);
          }),
        );
        return { pair, plan: built.plan, snapshot: built.snapshot, wholeFiles };
      },
    });
  }
  if (booleanFlag(args, "move-deps")) {
    if (booleanFlag(args, "all") || hasFlag(args, "base") || booleanFlag(args, "deps")) {
      throw new UsageError(
        "--move-deps is a current-state action; it cannot be combined with --all, --base, or --deps",
      );
    }
    const { moveDepsCleanup } = await import("./deps.ts");
    return moveDepsCleanup(root, args);
  }
  if (booleanFlag(args, "deps")) {
    if (booleanFlag(args, "all") || hasFlag(args, "base")) {
      throw new UsageError("--deps is a current-state action; it cannot be combined with --all or --base");
    }
    const { depsCleanup } = await import("./deps.ts");
    return depsCleanup(root, args);
  }
  if (!booleanFlag(args, "all")) {
    return branchCleanupCommand(root, args, "clean");
  }
  if (hasFlag(args, "base")) {
    throw new UsageError("--all and --base cannot be used together: current-state cleanup has no branch base");
  }
  return runCleanup(root, args, {
    command: "clean",
    scope: "current",
    extraFlags: ["all", "with", "tests", "build"],
    prepare: async ({ root: repository, args: parsed, config, tier }) => {
      const built = await buildCurrentPlan(repository, config, parsed, undefined, analysis);
      const pair: AnalysisPair = {
        base: built.snapshot,
        head: built.snapshot,
        // CurrentDelta carries richer `head` and `batches` shapes than the wire
        // DeltaReport. Consumers of AnalysisPair.delta require the wire type, so
        // the stored synthetic delta is deliberately cast here.
        delta: built.delta as unknown as DeltaReport,
        // The current state is its own base. A receipt still needs a name.
        baseRef: "HEAD",
        baseCommit: built.head,
        headCommit: built.head,
        dirty: built.dirty,
        build: built.build,
        baseDirectory: repository,
        baseObjects: false,
        cleanup: () => {},
      };
      storePlan(repository, pair, built.plan, tier);
      const wholeFiles = new Set(
        built.snapshot.unusedFiles.filter((path) => {
          const file = built.snapshot.files.find((candidate) => candidate.path === path);
          return file !== undefined && isEligibleFile(file);
        }),
      );
      return { pair, plan: built.plan, snapshot: built.snapshot, wholeFiles };
    },
  });
}
