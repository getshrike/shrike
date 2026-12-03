/**
 * Monorepo workspace scoping.
 *
 * A workspace is a package the engine discovered from a `package.json`.
 * `--workspace <glob>` matches the package name or its repository-relative
 * directory. The graph still analyzes the whole repository so reachability
 * across workspace boundaries stays correct; this module filters the reported
 * candidates, diagnostics, and dependency findings to the selected packages.
 */
import type { Diagnostic, GraphSnapshot, PackageManifest } from "@shrike/protocol";

import type { DeltaReport } from "./cli-types.ts";
import type { DependencyReport } from "./dependencies.ts";
import { isEligibleFile } from "./eligibility.ts";
import { UsageError } from "./errors.ts";
import type { CleanupReport } from "./report/types.ts";
import { compareText } from "./report/format.ts";

export interface WorkspaceMatch {
  name: string;
  /** Repository-relative directory; the root package is the empty string. */
  directory: string;
}

function normalize(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function globRegex(pattern: string): RegExp {
  let source = "";
  const value = normalize(pattern);
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index] ?? "";
    if (character === "*") {
      if (value[index + 1] === "*") {
        source += ".*";
        index += 1;
      } else {
        source += "[^/]*";
      }
    } else if (character === "?") {
      source += "[^/]";
    } else {
      source += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

function matchesWorkspace(manifest: PackageManifest, glob: string): boolean {
  const matcher = globRegex(glob);
  const directory = normalize(manifest.directory);
  const name = manifest.json.name ?? "";
  return matcher.test(directory) || (name.length > 0 && matcher.test(name));
}

/** Resolve patterns against discovered manifests, deterministically ordered. */
export function resolveWorkspaces(
  manifests: readonly PackageManifest[],
  patterns: readonly string[],
): WorkspaceMatch[] {
  const matches = new Map<string, WorkspaceMatch>();
  for (const manifest of manifests) {
    if (!patterns.some((pattern) => matchesWorkspace(manifest, pattern))) continue;
    const directory = normalize(manifest.directory);
    const name = manifest.json.name ?? directory;
    if (!matches.has(directory)) matches.set(directory, { name, directory });
  }
  return [...matches.values()].sort(
    (left, right) =>
      compareText(left.directory, right.directory) || compareText(left.name, right.name),
  );
}

/** Resolve CLI patterns, failing closed when nothing matches. */
export function requireWorkspaces(
  manifests: readonly PackageManifest[],
  patterns: readonly string[],
): WorkspaceMatch[] {
  if (patterns.length === 0) return [];
  const matches = resolveWorkspaces(manifests, patterns);
  if (matches.length === 0) {
    throw new UsageError(
      `no workspace matched ${patterns.join(", ")}; run from a repository with a package.json`,
    );
  }
  return matches;
}

export function describeWorkspaces(workspaces: readonly WorkspaceMatch[]): string {
  return workspaces
    .map((workspace) => (workspace.directory === "" ? `${workspace.name} (root)` : workspace.directory))
    .join(", ");
}

/** The file part of a `file#symbol` key. */
export function subjectFile(subject: string): string {
  const hash = subject.indexOf("#");
  return hash < 0 ? subject : subject.slice(0, hash);
}

export function inWorkspace(file: string, workspaces: readonly WorkspaceMatch[]): boolean {
  return workspaces.some(
    (workspace) =>
      workspace.directory === "" ||
      file === workspace.directory ||
      file.startsWith(`${workspace.directory}/`),
  );
}

function keepDiagnostic(diagnostic: Diagnostic, workspaces: readonly WorkspaceMatch[]): boolean {
  return diagnostic.file === undefined || inWorkspace(diagnostic.file, workspaces);
}

/**
 * Filter a snapshot's reported findings in place. Files, symbols, and edges
 * stay intact: the engine used them to prove reachability, and dropping them
 * would make a scoped run disagree with a full run.
 */
export function scopeSnapshot(
  snapshot: GraphSnapshot,
  workspaces: readonly WorkspaceMatch[],
): GraphSnapshot {
  if (workspaces.length === 0 || workspaces.some((workspace) => workspace.directory === "")) {
    return snapshot;
  }
  snapshot.candidates = snapshot.candidates.filter((key) =>
    inWorkspace(subjectFile(key), workspaces));
  snapshot.unusedFiles = snapshot.unusedFiles.filter((file) => inWorkspace(file, workspaces));
  snapshot.internalOnly = snapshot.internalOnly.filter((key) =>
    inWorkspace(subjectFile(key), workspaces));
  snapshot.diagnostics = snapshot.diagnostics.filter((diagnostic) =>
    keepDiagnostic(diagnostic, workspaces));
  return snapshot;
}

/**
 * Filter a built report and recompute the workspace-relative totals.
 *
 * Protected entries and analyzed line counts are report facts, not graph
 * edges, so they can be narrowed after the analysis without weakening
 * reachability. Removable totals already come from the scoped candidates.
 */
export function scopeReport(
  report: CleanupReport,
  snapshot: Pick<GraphSnapshot, "files">,
  workspaces: readonly WorkspaceMatch[],
): CleanupReport {
  if (workspaces.length === 0 || workspaces.some((workspace) => workspace.directory === "")) {
    return report;
  }
  const protectedItems = report.protected.filter((item) => inWorkspace(item.path, workspaces));
  let analyzedFiles = 0;
  let analyzedLines = 0;
  for (const file of snapshot.files) {
    if (!inWorkspace(file.path, workspaces) || !isEligibleFile(file)) continue;
    analyzedFiles += 1;
    analyzedLines += file.lines;
  }
  return {
    ...report,
    protected: protectedItems,
    workspace: workspaces.map((workspace) => workspace.directory),
    summary: {
      ...report.summary,
      analyzedFiles,
      analyzedLines,
      deadWeightBasisPoints: analyzedLines === 0
        ? 0
        : Math.round((report.summary.removableLines * 10000) / analyzedLines),
      protectedItems: protectedItems.length,
    },
  };
}

export function scopeDelta(delta: DeltaReport, workspaces: readonly WorkspaceMatch[]): DeltaReport {
  if (workspaces.length === 0 || workspaces.some((workspace) => workspace.directory === "")) {
    return delta;
  }
  delta.newlyDead = delta.newlyDead.filter((item) => inWorkspace(item.file, workspaces));
  delta.newlyDeadFiles = delta.newlyDeadFiles.filter((file) => inWorkspace(file, workspaces));
  delta.diagnostics = delta.diagnostics.filter((diagnostic) =>
    keepDiagnostic(diagnostic, workspaces));
  delta.cascade = {
    symbols: delta.newlyDead.length,
    files: delta.newlyDeadFiles.length,
    lines: delta.newlyDead.reduce((total, item) => total + item.estimatedLines, 0),
  };
  return delta;
}

/** Keep only the selected packages and recompute the summary from them. */
export function scopeDependencies(
  report: DependencyReport,
  workspaces: readonly WorkspaceMatch[],
): DependencyReport {
  if (workspaces.length === 0 || workspaces.some((workspace) => workspace.directory === "")) {
    return report;
  }
  const packages = report.packages.filter((pkg) => inWorkspace(pkg.directory, workspaces));
  const unusedByKind = {
    dependencies: 0,
    devDependencies: 0,
    optionalDependencies: 0,
    peerDependencies: 0,
  };
  for (const pkg of packages) {
    for (const item of pkg.unused) unusedByKind[item.kind] += 1;
  }
  return {
    packages,
    summary: {
      packages: packages.length,
      unused: packages.reduce((total, pkg) => total + pkg.unused.length, 0),
      misplaced: packages.reduce((total, pkg) => total + pkg.misplaced.length, 0),
      unlisted: packages.reduce((total, pkg) => total + pkg.unlisted.length, 0),
      transitive: packages.reduce((total, pkg) => total + pkg.transitive.length, 0),
      unusedByKind,
    },
  };
}
