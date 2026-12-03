/**
 * Cleanup baselines.
 *
 * A baseline stores content-addressed candidate IDs. It can hide a known
 * finding, never a new one: if the evidence changes the ID changes and the
 * candidate is reported again. Baselines are host-side filters; the engine
 * still emits every candidate.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { ConfigError } from "./errors.ts";
import type { CleanupCandidate } from "@shrike/protocol";
import type { CleanupReport, ReportGroup, ReportSummary } from "./report/types.ts";
import { compareText } from "./report/format.ts";

export interface CleanupBaselineEntry {
  id: string;
  kind: string;
  subject: string;
}

export interface CleanupBaselineSummary {
  candidates: number;
  removableFiles: number;
  removableSymbols: number;
  removableLines: number;
  deadWeightBasisPoints: number;
}

export interface CleanupBaseline {
  schemaVersion: "1.0";
  kind: "cleanup-baseline";
  candidates: CleanupBaselineEntry[];
  /** Present on baselines written by 1.4+; older files are still valid. */
  summary?: CleanupBaselineSummary;
}

export interface BaselineGrowth {
  growth: boolean;
  reason: "summary" | "new-candidates";
  current: CleanupBaselineSummary;
  baseline: CleanupBaselineSummary | null;
}

export interface BaselineFilterResult {
  candidates: CleanupCandidate[];
  hidden: CleanupBaselineEntry[];
}

export function loadCleanupBaseline(path: string): CleanupBaseline {
  if (!existsSync(path)) {
    throw new ConfigError(`baseline does not exist: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(
      `could not read baseline ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    typeof parsed !== "object" || parsed === null ||
    (parsed as { schemaVersion?: unknown }).schemaVersion !== "1.0" ||
    (parsed as { kind?: unknown }).kind !== "cleanup-baseline" ||
    !Array.isArray((parsed as { candidates?: unknown }).candidates)
  ) {
    throw new ConfigError(`baseline ${path} is not a cleanup baseline`);
  }
  const candidates = (parsed as CleanupBaseline).candidates;
  for (const entry of candidates) {
    if (
      typeof entry.id !== "string" || !entry.id.startsWith("cand:") ||
      typeof entry.kind !== "string" || typeof entry.subject !== "string"
    ) {
      throw new ConfigError(`baseline ${path} contains an invalid entry`);
    }
  }
  const summary = (parsed as CleanupBaseline).summary;
  if (summary !== undefined) {
    const fields = [
      "candidates", "removableFiles", "removableSymbols", "removableLines", "deadWeightBasisPoints",
    ] as const;
    if (fields.some((field) => typeof summary[field] !== "number" || summary[field] < 0)) {
      throw new ConfigError(`baseline ${path} contains an invalid summary`);
    }
  }
  return parsed as CleanupBaseline;
}

export function writeBaselineEntries(
  path: string,
  entries: CleanupBaselineEntry[],
  summary?: CleanupBaselineSummary,
): CleanupBaseline {
  const baseline: CleanupBaseline = {
    schemaVersion: "1.0",
    kind: "cleanup-baseline",
    candidates: [...entries].sort((left, right) =>
      compareText(left.kind, right.kind) ||
      compareText(left.subject, right.subject) ||
      compareText(left.id, right.id)),
    ...(summary ? { summary } : {}),
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(baseline, null, 2)}\n`);
  return baseline;
}

export function baselineSummary(report: {
  candidates?: readonly unknown[];
  summary: {
    removableFiles: number;
    removableSymbols: number;
    removableLines: number;
    deadWeightBasisPoints: number;
  };
}): CleanupBaselineSummary {
  return {
    candidates: report.candidates?.length ?? 0,
    removableFiles: report.summary.removableFiles,
    removableSymbols: report.summary.removableSymbols,
    removableLines: report.summary.removableLines,
    deadWeightBasisPoints: report.summary.deadWeightBasisPoints,
  };
}

export function writeCleanupBaseline(
  path: string,
  candidates: CleanupCandidate[],
  summary?: CleanupBaselineSummary,
): CleanupBaseline {
  return writeBaselineEntries(path, candidates.map((candidate) => ({
    id: candidate.id,
    kind: candidate.kind,
    subject: candidate.subject,
  })), summary);
}

export function filterBaseline(
  candidates: CleanupCandidate[],
  baseline: CleanupBaseline,
): BaselineFilterResult {
  const known = new Map(baseline.candidates.map((entry) => [entry.id, entry]));
  const hidden: CleanupBaselineEntry[] = [];
  const kept: CleanupCandidate[] = [];
  for (const candidate of candidates) {
    const entry = known.get(candidate.id);
    if (entry) hidden.push(entry);
    else kept.push(candidate);
  }
  return { candidates: kept, hidden };
}

/**
 * Remove baselined candidates from a report and recompute the removable
 * counts that drive the exit code. Groups are filtered by subject so the human
 * view matches the machine view.
 */
export function filterReportBySubjects(
  report: CleanupReport,
  hiddenSubjects: ReadonlySet<string>,
): CleanupReport {
  const groups: ReportGroup[] = [];
  for (const group of report.groups) {
    const items = group.items.filter((item) =>
      !hiddenSubjects.has(item.symbol ?? "") && !hiddenSubjects.has(item.path));
    if (items.length === 0) continue;
    groups.push({
      ...group,
      items,
      removableLines: items.reduce((total, item) => total + item.lines, 0),
      removableSymbols: items.filter((item) => item.kind === "symbol").length,
      removableFiles: items.filter((item) => item.kind === "file").length,
    });
  }
  const summary: ReportSummary = {
    ...report.summary,
    removableFiles: groups.reduce((total, group) => total + group.removableFiles, 0),
    removableSymbols: groups.reduce((total, group) => total + group.removableSymbols, 0),
    removableExports: groups.reduce(
      (total, group) => total + group.items.filter((item) => item.kind === "symbol" && item.classification !== "advisory").length,
      0,
    ),
    removableLines: groups.reduce((total, group) => total + group.removableLines, 0),
  };
  summary.deadWeightBasisPoints = summary.analyzedLines === 0
    ? 0
    : Math.floor((summary.removableLines * 10_000) / summary.analyzedLines);
  return { ...report, summary, groups };
}

export function applyBaselineToReport(
  report: CleanupReport,
  baseline: CleanupBaseline,
  path: string,
): CleanupReport {
  if (!report.candidates) return report;
  const current = baselineSummary(report);
  const { candidates, hidden } = filterBaseline(report.candidates, baseline);
  const filtered = filterReportBySubjects(report, new Set(hidden.map((entry) => entry.subject)));
  const growth: BaselineGrowth = baseline.summary
    ? {
      growth:
        current.candidates > baseline.summary.candidates ||
        current.deadWeightBasisPoints > baseline.summary.deadWeightBasisPoints,
      reason: "summary",
      current,
      baseline: baseline.summary,
    }
    : {
      // A legacy baseline has no recorded totals, so any candidate outside the
      // baseline is growth.
      growth: candidates.length > 0,
      reason: "new-candidates",
      current,
      baseline: null,
    };
  return {
    ...filtered,
    candidates,
    gaps: filtered.gaps?.filter((gap) => !hidden.some((entry) => entry.id === gap.candidate)),
    baseline: { path, hidden: hidden.length },
    baselineGrowth: growth,
  };
}
