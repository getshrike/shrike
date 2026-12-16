/**
 * Deterministic plain-text renderer for a `CleanupReport`.
 *
 * The renderer is pure: it reads the report model, never the working tree, and
 * never recomputes the metric. Width and colour are explicit options so tests
 * do not depend on the host terminal.
 */
import {
  clampWidth,
  codePointLength,
  colorize,
  compareText,
  formatCount,
  formatInteger,
  percentage,
  renderBar,
  shortCommit,
  truncateEnd,
  truncatePath,
} from "./format.ts";
import type {
  CleanupItem,
  CleanupReport,
  ProtectedReason,
  ReportGroup,
} from "./types.ts";

export interface RenderOptions {
  width: number;
  color: boolean;
  quiet?: boolean;
  verbose?: boolean;
  /** Show the estimated context-token impact on candidates. */
  contextCost?: boolean;
}

const ACCENT = 36;
const DIM = 2;

/** Resolve width in the documented order: flag, stream, env, 80. */
export function resolveWidth(
  explicit: number | undefined,
  streamWidth: number | undefined,
  envColumns: string | undefined,
): number {
  const envValue = envColumns === undefined ? undefined : Number.parseInt(envColumns, 10);
  const candidate = explicit
    ?? (Number.isFinite(streamWidth) ? streamWidth : undefined)
    ?? (Number.isFinite(envValue) ? envValue : undefined)
    ?? 80;
  return clampWidth(candidate);
}

/** Colour only when the caller allows it and the terminal is colour-capable. */
export function colorEnabled(
  streamIsTTY: boolean,
  env: Readonly<Record<string, string | undefined>>,
  json: boolean,
): boolean {
  if (json) return false;
  if (env.NO_COLOR !== undefined) return false;
  if (env.FORCE_COLOR === "0") return false;
  if (env.TERM === "dumb") return false;
  return streamIsTTY;
}

function padTo(text: string, width: number): string {
  const length = codePointLength(text);
  return length >= width ? text : `${text}${" ".repeat(width - length)}`;
}

function wrapWords(text: string, width: number): string[] {
  const words = text.split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) return [""];
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current.length === 0) {
      current = word;
    } else if (codePointLength(current) + 1 + codePointLength(word) <= width) {
      current = `${current} ${word}`;
    } else {
      lines.push(truncateEnd(current, width));
      current = word;
    }
  }
  if (current.length > 0) lines.push(truncateEnd(current, width));
  return lines;
}

function hasRemovable(report: CleanupReport): boolean {
  return report.summary.removableFiles > 0 || report.summary.removableSymbols > 0;
}

function headerLines(report: CleanupReport, width: number): string[] {
  const narrow = width < 60;
  const scope = report.mode === "current"
    ? narrow ? "current" : "current state"
    : "branch";
  let header = `Shrike report · ${scope}`;
  if (!narrow && report.mode === "branch") {
    const ref = report.base?.ref ?? report.base?.commit;
    if (ref) header = `Shrike report · branch vs ${ref}`;
  }
  if (!narrow) header = `${header} · ${shortCommit(report.head.commit)}`;
  if (report.head.dirty) header = `${header} · dirty`;
  const lines = [truncateEnd(header, width)];
  if (report.head.dirty) {
    const warning = "Dirty tree: this report is local feedback, not a CI receipt.";
    for (const part of wrapWords(warning, width - 2)) lines.push(`  ${part}`);
  }
  return lines;
}

function barCells(width: number): number {
  if (width < 60) return 20;
  if (width < 80) return 28;
  return Math.min(48, Math.max(36, width - 44));
}

function deadWeightLines(
  report: CleanupReport,
  width: number,
  color: boolean,
): string[] {
  const summary = report.summary;
  if (summary.analyzedLines === 0) {
    return [
      "  Dead weight  n/a",
      "  No analyzable source lines were found.",
    ];
  }
  const value = percentage(summary.deadWeightBasisPoints, summary.removableLines);
  const label = colorize("Dead weight", DIM, color);
  const lines = [`  ${label}  ${colorize(value, ACCENT, color)}`];
  const fraction = `${formatCount(summary.removableLines, "removable line")} / ${formatCount(summary.analyzedLines, "analyzed source line")}`;
  for (const part of wrapWords(fraction, width - 2)) lines.push(`  ${part}`);
  const bar = renderBar(summary.deadWeightBasisPoints, barCells(width), summary.removableLines > 0);
  if (color) {
    const filled = /^█*/.exec(bar)?.[0] ?? "";
    const empty = bar.slice(filled.length);
    lines.push(`  ${colorize(filled, ACCENT, true)}${empty}`);
  } else {
    lines.push(`  ${bar}`);
  }
  return lines;
}

function countLines(report: CleanupReport, width: number): string[] {
  const summary = report.summary;
  const files = formatCount(summary.removableFiles, "file");
  let symbols = formatCount(summary.removableSymbols, "symbol");
  if (summary.removableExports !== summary.removableSymbols) {
    symbols = `${symbols} (${formatCount(summary.removableExports, "export")})`;
  }
  const dependencies = summary.unusedDependencies > 0
    ? `${formatCount(summary.unusedDependencies, "dependency", "dependencies")} (advisory)`
    : null;
  const protectedItems = summary.protectedItems > 0
    ? `${formatInteger(summary.protectedItems)} protected`
    : null;
  const diagnostics = summary.diagnostics.total > 0
    ? `${formatCount(summary.diagnostics.total, "diagnostic")}${summary.diagnostics.actionable > 0
      ? ` (${formatInteger(summary.diagnostics.actionable)} actionable)`
      : ""}`
    : null;

  const first = [files, symbols, ...(dependencies ? [dependencies] : [])];
  const second = [...(protectedItems ? [protectedItems] : []), ...(diagnostics ? [diagnostics] : [])];
  const lines: string[] = [];
  if (width < 60) {
    for (const part of [...first, ...second]) lines.push(truncateEnd(`  ${part}`, width));
  } else {
    for (const parts of [first, second]) {
      if (parts.length === 0) continue;
      const joined = parts.join(" · ");
      if (codePointLength(joined) <= width - 2) {
        lines.push(`  ${joined}`);
      } else {
        for (const part of parts) lines.push(truncateEnd(`  ${part}`, width));
      }
    }
  }

  if (report.mode === "branch" && report.preexisting) {
    const { symbols: preSymbols, files: preFiles, lines: preLines } = report.preexisting;
    if (preSymbols > 0 || preFiles > 0 || preLines > 0) {
      const text = `Already dead before this branch: ${formatCount(preSymbols, "symbol")}, ${formatCount(preFiles, "file")}, ${formatCount(preLines, "line")} (not counted)`;
      for (const part of wrapWords(text, width - 2)) lines.push(`  ${part}`);
    }
  }
  return lines;
}

const CONFIDENCE_ORDER: Record<string, number> = {
  proven: 0,
  strong: 1,
  probable: 2,
  blocked: 3,
};

/**
 * The unified candidates grouped by kind, confidence, and action. The legacy
 * directory groups above stay in place; this section is additive and only
 * appears when `--cleanup` projected candidates.
 */
function candidateLines(
  report: CleanupReport,
  width: number,
  verbose: boolean,
  contextCost: boolean,
): string[] {
  const candidates = report.candidates ?? [];
  if (candidates.length === 0) return [];
  const blocked = candidates.filter((candidate) => candidate.confidence === "blocked").length;
  const actionable = candidates.length - blocked;
  const lines = [
    truncateEnd(
      `  Cleanup candidates  ${formatInteger(actionable)} actionable · ${formatInteger(blocked)} blocked`,
      width,
    ),
  ];
  const sorted = [...candidates].sort((left, right) =>
    compareText(left.kind, right.kind)
    || (CONFIDENCE_ORDER[left.confidence] ?? 99) - (CONFIDENCE_ORDER[right.confidence] ?? 99)
    || compareText(left.action, right.action)
    || compareText(left.subject, right.subject));
  const shown = verbose ? sorted : sorted.slice(0, 12);
  let group = "";
  for (const candidate of shown) {
    const next = `${candidate.kind} · ${candidate.confidence} · ${candidate.action}`;
    if (next !== group) {
      lines.push(truncateEnd(`  ${next}`, width));
      group = next;
    }
    const impactLines = candidate.impact?.lines ?? 0;
    const impact = impactLines > 0 ? `  -${formatCount(impactLines, "line")}` : "";
    const tokens = candidate.impact?.contextTokens ?? 0;
    const context = contextCost && tokens > 0
      ? `  ~${formatInteger(tokens)} tokens`
      : "";
    lines.push(truncateEnd(`    ${candidate.subject}${impact}${context}`, width));
  }
  if (sorted.length > shown.length) {
    lines.push(truncateEnd(
      `  … ${formatInteger(sorted.length - shown.length)} more; use --verbose to list all`,
      width,
    ));
  }
  return lines;
}

function groupCounts(group: ReportGroup): string {
  return [
    formatCount(group.removableLines, "line"),
    formatCount(group.removableSymbols, "symbol"),
    formatCount(group.removableFiles, "file"),
  ].join("   ");
}

function itemLine(item: CleanupItem): string {
  if (item.kind === "file") {
    return `    ${item.path}  (file, ${formatCount(item.lines, "line")})`;
  }
  const key = item.symbol ?? `${item.path}#${item.name ?? item.id}`;
  const trigger = item.trigger ? `  [${item.trigger.kind}]` : "";
  return `    ${key}  -${formatCount(item.lines, "line")}${trigger}`;
}

export function sortedReportGroups(report: CleanupReport): ReportGroup[] {
  return [...report.groups].sort(
    (left, right) =>
      right.removableLines - left.removableLines
      || compareText(left.directory, right.directory),
  );
}

function groupLines(
  report: CleanupReport,
  width: number,
  verbose: boolean,
): string[] {
  const groups = sortedReportGroups(report);
  if (groups.length === 0) return [];
  const shown = verbose ? groups : groups.slice(0, 8);
  const counts = shown.map(groupCounts);
  const longestDirectory = Math.max(...shown.map((group) => codePointLength(group.directory)));
  const widestCounts = Math.max(...counts.map((value) => codePointLength(value)));
  const oneLine = width >= 60 && width - 4 - widestCounts >= 12;
  const directoryWidth = Math.max(
    1,
    Math.min(longestDirectory, width - 4 - widestCounts),
  );
  const lines: string[] = [];
  for (const [index, group] of shown.entries()) {
    const renderedCounts = counts[index] ?? groupCounts(group);
    if (oneLine) {
      const directory = padTo(truncatePath(group.directory, directoryWidth), directoryWidth);
      lines.push(truncateEnd(`  ${directory}  ${renderedCounts}`, width));
    } else {
      lines.push(truncateEnd(`  ${truncatePath(group.directory, width - 2)}`, width));
      lines.push(truncateEnd(`    ${renderedCounts}`, width));
    }
    if (verbose) {
      const items = group.items.slice(0, 20);
      for (const item of items) lines.push(truncateEnd(itemLine(item), width));
      if (group.items.length > items.length) {
        lines.push(truncateEnd(`    ... ${formatInteger(group.items.length - items.length)} more items`, width));
      }
    }
  }
  if (!verbose && groups.length > shown.length) {
    lines.push(truncateEnd(`  ... ${formatInteger(groups.length - shown.length)} more groups (--verbose)`, width));
  }
  return lines;
}

function protectedLines(report: CleanupReport, width: number, verbose: boolean): string[] {
  if (report.summary.protectedItems === 0 || report.protected.length === 0) return [];
  const byReason = new Map<ProtectedReason, { count: number; example: string | null }>();
  for (const item of report.protected) {
    const entry = byReason.get(item.reason) ?? { count: 0, example: null };
    entry.count += 1;
    if (!entry.example) entry.example = item.symbol ?? item.path;
    byReason.set(item.reason, entry);
  }
  const rows = [...byReason.entries()].sort(
    ([leftReason, left], [rightReason, right]) =>
      right.count - left.count || compareText(leftReason, rightReason),
  );
  if (rows.length === 0) return [];
  const reasonWidth = Math.max(...rows.map(([reason]) => codePointLength(reason)));
  const lines = ["  Protected reasons"];
  for (const [reason, entry] of rows) {
    let text = `    ${padTo(reason, reasonWidth)}  ${formatInteger(entry.count)}`;
    if (verbose && entry.example) text += `  (e.g. ${entry.example})`;
    lines.push(truncateEnd(text, width));
  }
  return lines;
}

function dependencyLines(report: CleanupReport, width: number): string[] {
  if (report.dependencies.length === 0) return [];
  const lines = ["  Dependencies (advisory)"];
  for (const dependency of report.dependencies) {
    const text = `    ${dependency.package}: ${dependency.name}  [${dependency.kind}]`;
    lines.push(truncateEnd(text, width));
  }
  return lines;
}

function diagnosticsLines(report: CleanupReport, width: number, verbose: boolean): string[] {
  if (report.diagnostics.total === 0) return [];
  const action = report.diagnostics.actionable > 0
    ? ` (${formatInteger(report.diagnostics.actionable)} actionable)`
    : "";
  const lines = [`  Diagnostics  ${formatInteger(report.diagnostics.total)}${action}`];
  if (verbose) {
    for (const group of report.diagnostics.groups) {
      const files = group.files.slice(0, 3);
      const suffix = files.length > 0 ? `  [${files.join(", ")}]` : "";
      lines.push(truncateEnd(
        `    ${group.category}: ${formatInteger(group.count)} × ${group.code}${suffix}`,
        width,
      ));
    }
    return lines;
  }
  const byCategory = new Map<string, { count: number; actionable: boolean }>();
  for (const group of report.diagnostics.groups) {
    const entry = byCategory.get(group.category) ?? { count: 0, actionable: group.actionable };
    entry.count += group.count;
    entry.actionable = entry.actionable || group.actionable;
    byCategory.set(group.category, entry);
  }
  const categories = [...byCategory.entries()].sort(
    ([leftName, left], [rightName, right]) =>
      Number(right.actionable) - Number(left.actionable)
      || right.count - left.count
      || compareText(leftName, rightName),
  );
  if (categories.length > 0) {
    lines.push(truncateEnd(
      `    ${categories.map(([name, entry]) => `${name}: ${formatInteger(entry.count)}`).join(" · ")}`,
      width,
    ));
  }
  return lines;
}

function advisoryLines(report: CleanupReport, width: number): string[] {
  const advisories = report.advisories;
  if (!advisories || advisories.length === 0) return [];
  const lines = [
    `  Advisories (opt-in, informational)  ${formatInteger(advisories.length)}`,
  ];
  for (const item of advisories) {
    const location = item.file
      ? `${item.file}${item.span ? `:${item.span.line}:${item.span.column}` : ""}`
      : "";
    lines.push(truncateEnd(
      `    ${location ? `${location}  ` : ""}[${item.code}] ${item.message}`,
      width,
    ));
  }
  return lines;
}

export function firstWhySymbol(report: CleanupReport): string | null {
  for (const group of report.groups) {
    for (const item of group.items) {
      if (item.kind === "symbol" && item.symbol) return item.symbol;
    }
  }
  return null;
}

export function nextCommands(report: CleanupReport): string[] {
  const base = report.base?.ref ?? report.base?.commit ?? "origin/main";
  if (report.mode === "current") {
    return hasRemovable(report)
      ? ["npx getshrike clean --all", "npx getshrike report --verbose"]
      : ["npx getshrike scan", "npx getshrike install"];
  }
  if (hasRemovable(report)) {
    const commands = [`npx getshrike clean --base ${base}`];
    const symbol = firstWhySymbol(report);
    if (symbol) commands.push(`npx getshrike why ${symbol}`);
    return commands;
  }
  return [`npx getshrike delta --base ${base}`];
}

function nextLines(report: CleanupReport, width: number, empty: boolean, quiet: boolean): string[] {
  const commands = nextCommands(report);
  const lines: string[] = [];
  if (empty && !quiet) lines.push("  No removable dead weight found.");
  lines.push(truncateEnd(`  Next: ${commands[0]}`, width));
  for (const command of commands.slice(1)) {
    lines.push(truncateEnd(`        ${command}`, width));
  }
  return lines;
}

export function renderReport(report: CleanupReport, options: RenderOptions): string {
  const width = clampWidth(options.width);
  const quiet = options.quiet === true;
  const verbose = options.verbose === true;
  const sections: string[][] = [];
  sections.push(headerLines(report, width));
  sections.push(deadWeightLines(report, width, options.color));
  sections.push(countLines(report, width));
  if (!quiet) {
    sections.push(candidateLines(report, width, verbose, options.contextCost === true));
    sections.push(groupLines(report, width, verbose));
    sections.push(protectedLines(report, width, verbose));
    if (verbose) sections.push(dependencyLines(report, width));
    sections.push(diagnosticsLines(report, width, verbose));
    sections.push(advisoryLines(report, width));
  }
  const empty = !hasRemovable(report);
  sections.push(nextLines(report, width, empty, quiet));
  return sections
    .filter((section) => section.length > 0)
    .map((section) => section.join("\n"))
    .join("\n\n");
}
