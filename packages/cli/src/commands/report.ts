import {
  booleanFlag, hasFlag, rejectUnknownFlags, stringFlag, stringFlags, type ParsedArgs,
} from "../args.ts";
import { analysisSelection } from "../cleanup.ts";
import { engineConfig, loadConfig } from "../config.ts";
import { analyzeDependencies, loadPackageManifests } from "../dependencies.ts";
import { summarizeDiagnostics, type DiagnosticLike } from "../diagnostics.ts";
import { headCommit, isDirty } from "../git.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { requestEngine } from "../engine.ts";
import { writeHuman, writeJson, writeRawJson, writeStderr } from "../output.ts";
import { analyze, analyzePair, guardPayload } from "../session.ts";
import {
  buildBranchReport, buildCurrentReport, reportDiagnostics, reportExitCode,
} from "../report/build.ts";
import { colorEnabled, renderReport, resolveWidth } from "../report/render.ts";
import { loadTuiModule } from "../tui/load.ts";
import {
  requireWorkspaces, scopeDelta, scopeDependencies, scopeReport, scopeSnapshot,
} from "../workspace.ts";
import type { GuardReport, Plan } from "../cli-types.ts";
import type { CleanupReport } from "../report/types.ts";
import { collectAdvisories } from "../advisories.ts";

const REPORT_FLAGS = [
  "base",
  "json",
  "verbose",
  "quiet",
  "no-tui",
  "width",
  "allow-dirty",
  "cleanup",
  "with",
  "tests",
  "routes",
  "build",
  "baseline",
  "format",
  "workspace",
  "fail-on-parse-error",
  "fail-on-baseline-growth",
  "help",
];

const REPORT_FORMATS = ["human", "json", "sarif", "codeclimate", "gitlab", "github"] as const;
type ReportFormat = (typeof REPORT_FORMATS)[number];

function reportFormat(args: ParsedArgs): ReportFormat {
  const explicit = stringFlag(args, "format");
  const value = explicit ?? (booleanFlag(args, "json") ? "json" : "human");
  if (!REPORT_FORMATS.includes(value as ReportFormat)) {
    throw new UsageError(
      `invalid --format value: ${value}; expected ${REPORT_FORMATS.join(", ")}`,
    );
  }
  if (explicit !== undefined && explicit !== "json" && booleanFlag(args, "json")) {
    throw new UsageError(`--json cannot be combined with --format ${explicit}`);
  }
  return value as ReportFormat;
}

interface CleanupForReport {
  candidates: import("@shrike/protocol").CleanupCandidate[];
  projection: import("@shrike/protocol").CleanupProjection;
  suppressions?: { total: number; matched: number; stale: number; missingReason: number };
  hiddenSubjects: Set<string>;
}

async function cleanupForReport(
  root: string,
  snapshot: Awaited<ReturnType<typeof analyze>>,
  config: Awaited<ReturnType<typeof loadConfig>>,
  withValue: string | undefined,
  buildPath?: string,
  guards: import("../cleanup.ts").GuardCandidate[] = [],
): Promise<CleanupForReport> {
  const { projectCleanupForRoot } = await import("../cleanup.ts");
  const { projection, suppressions, hiddenSubjects } = await projectCleanupForRoot(
    root,
    snapshot,
    config,
    withValue,
    buildPath,
    guards,
  );
  return {
    candidates: projection.candidates,
    projection,
    suppressions,
    hiddenSubjects: new Set(hiddenSubjects),
  };
}

function mergeProjectionDiagnostics(
  report: CleanupReport,
  snapshotDiagnostics: readonly DiagnosticLike[],
  projectionDiagnostics: readonly DiagnosticLike[],
): CleanupReport {
  if (projectionDiagnostics.length === 0) return report;
  const summary = summarizeDiagnostics([...snapshotDiagnostics, ...projectionDiagnostics]);
  report.diagnostics = reportDiagnostics(summary);
  report.summary.diagnostics = {
    total: summary.total,
    actionable: summary.actionable,
    informational: summary.informational,
  };
  return report;
}

async function applyBaselineFlag(
  root: string,
  report: CleanupReport,
  config: Awaited<ReturnType<typeof loadConfig>>,
  explicit: string | undefined,
): Promise<CleanupReport> {
  const baselinePath = explicit ?? config.suppressions.baseline ?? undefined;
  if (!baselinePath) return report;
  const { resolveInside } = await import("../recovery.ts");
  const { loadCleanupBaseline, applyBaselineToReport } = await import("../cleanup-baseline.ts");
  const absolute = resolveInside(root, baselinePath);
  return applyBaselineToReport(report, loadCleanupBaseline(absolute), baselinePath);
}

function parseErrors(report: CleanupReport): number {
  return report.diagnostics.groups
    .filter((group) => group.category === "parse")
    .reduce((total, group) => total + group.count, 0);
}

function reportGate(report: CleanupReport, args: ParsedArgs): number {
  if (booleanFlag(args, "fail-on-parse-error") && parseErrors(report) > 0) {
    return ExitCode.FINDINGS;
  }
  if (booleanFlag(args, "fail-on-baseline-growth") && report.baselineGrowth?.growth) {
    return ExitCode.FINDINGS;
  }
  return reportExitCode(report);
}

function parseWidth(args: ParsedArgs): number | undefined {
  const raw = stringFlag(args, "width");
  if (raw === undefined) {
    if (hasFlag(args, "width")) throw new UsageError("--width requires a value");
    return undefined;
  }
  if (!/^\d+$/.test(raw)) throw new UsageError(`invalid --width value: ${raw}`);
  return Number.parseInt(raw, 10);
}

/**
 * Build the cleanup report without writing it. One analysis per invocation:
 * current scope calls `analyze`; branch scope calls `analyzePair` and reuses its
 * head snapshot and delta for the plan.
 */
export async function buildCleanupReport(
  root: string,
  args: ParsedArgs,
): Promise<CleanupReport> {
  if (args.positionals.length > 0) {
    throw new UsageError(`unexpected argument: ${args.positionals[0]}`);
  }
  rejectUnknownFlags(args, REPORT_FLAGS);
  if (booleanFlag(args, "verbose") && booleanFlag(args, "quiet")) {
    throw new UsageError("--verbose and --quiet cannot be used together");
  }
  const base = stringFlag(args, "base");
  if (base !== undefined && base.length === 0) {
    throw new UsageError("--base requires a non-empty ref");
  }
  const analysis = analysisSelection(args);
  const cleanupRequested = booleanFlag(args, "cleanup") || analysis !== undefined;
  const workspacePatterns = stringFlags(args, "workspace");
  if (base === undefined) {
    const config = await loadConfig(root);
    const snapshot = await analyze(root, config);
    const manifests = await loadPackageManifests(root);
    const workspaces = requireWorkspaces(manifests, workspacePatterns);
    scopeSnapshot(snapshot, workspaces);
    const dependencies = scopeDependencies(
      analyzeDependencies(root, snapshot, config.ignoreDependencies, manifests),
      workspaces,
    );
    const advisoryDiagnostics = await collectAdvisories(root, snapshot, config);
    const snapshotDiagnostics = [...(snapshot.diagnostics ?? []), ...advisoryDiagnostics];
    const diagnostics = summarizeDiagnostics(snapshotDiagnostics);
    let report = buildCurrentReport({
      snapshot,
      headCommit: headCommit(root),
      dirty: isDirty(root),
      dependencies,
      diagnostics,
    });
    if (advisoryDiagnostics.length > 0) {
      report.advisories = advisoryDiagnostics.map((item) => ({
        category: item.category,
        actionable: false,
        code: item.code,
        severity: item.severity,
        message: item.message,
        ...(item.file !== undefined ? { file: item.file } : {}),
        ...(item.span !== undefined ? { span: item.span } : {}),
      }));
    }
    if (cleanupRequested) {
      const { cleanupReportFields } = await import("../cleanup.ts");
      const { filterReportBySubjects } = await import("../cleanup-baseline.ts");
      const cleanup = await cleanupForReport(
        root,
        snapshot,
        config,
        analysis,
        stringFlag(args, "build"),
      );
      Object.assign(report, cleanupReportFields({
        ...cleanup.projection,
        candidates: cleanup.candidates,
      }));
      report = mergeProjectionDiagnostics(
        report,
        snapshotDiagnostics,
        cleanup.projection.diagnostics,
      );
      if (cleanup.suppressions) report.suppressions = cleanup.suppressions;
      if (cleanup.hiddenSubjects.size > 0) {
        report = filterReportBySubjects(report, cleanup.hiddenSubjects);
      }
    }
    report = scopeReport(report, snapshot, workspaces);
    if (cleanupRequested) {
      report = await applyBaselineFlag(root, report, config, stringFlag(args, "baseline"));
      if (workspaces.length > 0) report.baselineGrowth = undefined;
    }
    return report;
  }

  const pair = await analyzePair(root, args, {
    extraFlags: [
      "verbose", "quiet", "no-tui", "width", "cleanup", "with", "tests", "routes", "build",
      "workspace", "fail-on-parse-error", "fail-on-baseline-growth", "format", "baseline",
    ],
  });
  try {
    const config = await loadConfig(root);
    const manifests = await loadPackageManifests(root);
    const workspaces = requireWorkspaces(manifests, workspacePatterns);
    if (workspaces.length > 0) {
      scopeSnapshot(pair.head, workspaces);
      pair.delta = scopeDelta(pair.delta, workspaces);
    }
    const plan = await requestEngine<Plan>("plan", {
      snapshot: pair.head,
      delta: pair.delta,
      config: engineConfig(config),
    });
    const dependencies = scopeDependencies(
      analyzeDependencies(root, pair.head, config.ignoreDependencies, manifests),
      workspaces,
    );
    const advisoryDiagnostics = await collectAdvisories(root, pair.head, config);
    const headDiagnostics = [...(pair.head.diagnostics ?? []), ...advisoryDiagnostics];
    const diagnostics = summarizeDiagnostics(headDiagnostics);
    let report = buildBranchReport({
      head: pair.head,
      delta: pair.delta,
      plan,
      baseRef: pair.baseRef,
      baseCommit: pair.baseCommit,
      headCommit: pair.headCommit,
      dirty: pair.dirty,
      dependencies,
      diagnostics,
    });
    if (advisoryDiagnostics.length > 0) {
      report.advisories = advisoryDiagnostics.map((item) => ({
        category: item.category,
        actionable: false,
        code: item.code,
        severity: item.severity,
        message: item.message,
        ...(item.file !== undefined ? { file: item.file } : {}),
        ...(item.span !== undefined ? { span: item.span } : {}),
      }));
    }
    if (cleanupRequested) {
      const { cleanupReportFields, guardCandidates } = await import("../cleanup.ts");
      const { filterReportBySubjects } = await import("../cleanup-baseline.ts");
      const guard = await requestEngine<GuardReport>("guard", guardPayload(pair, root));
      const cleanup = await cleanupForReport(
        root,
        pair.head,
        config,
        analysis,
        stringFlag(args, "build"),
        guardCandidates(guard.findings),
      );
      Object.assign(report, cleanupReportFields({
        ...cleanup.projection,
        candidates: cleanup.candidates,
      }));
      report = mergeProjectionDiagnostics(
        report,
        headDiagnostics,
        cleanup.projection.diagnostics,
      );
      if (cleanup.suppressions) report.suppressions = cleanup.suppressions;
      if (cleanup.hiddenSubjects.size > 0) {
        report = filterReportBySubjects(report, cleanup.hiddenSubjects);
      }
    }
    report = scopeReport(report, pair.head, workspaces);
    if (cleanupRequested) {
      report = await applyBaselineFlag(root, report, config, stringFlag(args, "baseline"));
      if (workspaces.length > 0) report.baselineGrowth = undefined;
    }
    return report;
  } finally {
    pair.cleanup();
  }
}

export interface ReportCommandOptions {
  /** Try the interactive view when the caller has already passed the gate. */
  interactive?: boolean;
}

export async function reportCommand(
  root: string,
  args: ParsedArgs,
  options: ReportCommandOptions = {},
): Promise<number> {
  const width = parseWidth(args);
  const format = reportFormat(args);
  if (booleanFlag(args, "fail-on-baseline-growth")) {
    const config = await loadConfig(root);
    if (!stringFlag(args, "baseline") && !config.suppressions.baseline) {
      throw new UsageError(
        "--fail-on-baseline-growth requires --baseline or suppressions.baseline",
      );
    }
    args.values.set("cleanup", true);
  }
  // Machine reporters need the unified candidates, not only the grouped
  // summary. Asking for a reporter is the same request as --cleanup.
  if (format !== "human" && format !== "json") args.values.set("cleanup", true);
  const report = await buildCleanupReport(root, args);
  if (format !== "human") {
    if (format === "json") {
      writeJson(report);
    } else {
      const { renderReportFormat } = await import("@shrike/reporters");
      writeRawJson(renderReportFormat(report, format));
    }
    return reportGate(report, args);
  }

  const resolvedWidth = resolveWidth(width, process.stdout.columns, process.env.COLUMNS);
  const color = colorEnabled(Boolean(process.stdout.isTTY), process.env, false);
  // Context cost only affects the opt-in candidate section. Loading the config
  // here keeps the default report path free of an extra config evaluation.
  const contextCost = (report.candidates?.length ?? 0) > 0
    ? (await loadConfig(root)).cleanup.contextCost
    : false;
  const renderOptions = {
    width: resolvedWidth,
    color,
    quiet: booleanFlag(args, "quiet"),
    verbose: booleanFlag(args, "verbose"),
    contextCost,
  };
  if (options.interactive === true && !booleanFlag(args, "no-tui")) {
    const tui = await loadTuiModule();
    if (tui) {
      try {
        return await tui.runTui(report, renderOptions);
      } catch (error) {
        if (renderOptions.verbose) {
          writeStderr(`shrike: TUI unavailable: ${error instanceof Error ? error.message : String(error)}`);
          if (process.env.SHRIKE_DEBUG === "1" && error instanceof Error && error.stack) {
            writeStderr(error.stack);
          }
        }
      }
    }
  }
  writeHuman(renderReport(report, renderOptions));
  return reportGate(report, args);
}
