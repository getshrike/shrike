import { readFileSync } from "node:fs";
import { relative } from "node:path";

import {
  booleanFlag, hasFlag, rejectUnknownFlags, stringFlag, type ParsedArgs,
} from "../args.ts";
import { removeSpans, type SpanRemoval } from "../apply.ts";
import { cacheDirectory, engineConfig, loadConfig, type VerificationTier } from "../config.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { requestEngine } from "../engine.ts";
import { headCommit, isDirty } from "../git.ts";
import { analyze } from "../session.ts";
import { writeHuman, writeJson } from "../output.ts";
import { compareText, orderedChecks, parseTier, runCurrentStateAction } from "../receipts.ts";
import { detectRepositoryChecks, type PlannedSpan } from "@shrike/verifier";
import type { Snapshot, StyleItem, StyleReport } from "../cli-types.ts";

export interface CssRemoval extends SpanRemoval {
  subject: string;
  names: string[];
  startLine: number;
  endLine: number;
  lines: number;
  label: string;
}

export type CssAction =
  | "remove-css-class"
  | "remove-css-token"
  | "remove-keyframes"
  | "remove-font-face";

const CSS_ACTION_FLAGS: Record<CssAction, string> = {
  "remove-css-class": "css",
  "remove-css-token": "css-token",
  "remove-keyframes": "keyframes",
  "remove-font-face": "font-face",
};

const CSS_ACTION_SUFFIX: Record<CssAction, string> = {
  "remove-css-class": "class",
  "remove-css-token": "token",
  "remove-keyframes": "keyframes",
  "remove-font-face": "font-face",
};

/**
 * Group unused classes by their exact rule span.
 *
 * A selector such as `.a, .b` produces one entry per class but only one span.
 * Grouping keeps `removeSpans` from seeing overlapping edits. The engine only
 * emits a removal span when every class in that selector is unused, so the
 * group is safe to delete as a unit.
 */
export function cssRemovals(
  report: StyleReport,
  root: string,
): { removals: CssRemoval[]; skipped: string[] } {
  const groups = new Map<string, { file: string; start: number; end: number; line: number; endLine: number; names: Set<string> }>();
  const skipped: string[] = [];
  for (const entry of report.unusedClasses) {
    if (!entry.deletable || !entry.removalSpan) {
      skipped.push(`${entry.file}#.${entry.name}`);
      continue;
    }
    const span = entry.removalSpan;
    const key = `${entry.file}\u0000${span.start}\u0000${span.end}`;
    const existing = groups.get(key);
    if (existing) {
      existing.names.add(entry.name);
    } else {
      groups.set(key, {
        file: entry.file,
        start: span.start,
        end: span.end,
        line: Math.max(1, span.line),
        endLine: Math.max(1, span.endLine ?? span.line),
        names: new Set([entry.name]),
      });
    }
  }
  const removals: CssRemoval[] = [];
  for (const group of groups.values()) {
    let content: string;
    try {
      content = readFileSync(`${root}/${group.file}`, "utf8");
    } catch {
      skipped.push(`${group.file}#.${[...group.names].sort(compareText).join(",")}`);
      continue;
    }
    if (group.start < 0 || group.end > content.length || group.end <= group.start) {
      skipped.push(`${group.file}#.${[...group.names].sort(compareText).join(",")}`);
      continue;
    }
    const text = content.slice(group.start, group.end);
    if (!text.trimStart().startsWith(".") || !text.trimEnd().endsWith("}") || !text.includes("{")) {
      skipped.push(`${group.file}#.${[...group.names].sort(compareText).join(",")}`);
      continue;
    }
    const names = [...group.names].sort(compareText);
    removals.push({
      file: group.file,
      subject: `${group.file}#${names.map((name) => `.${name}`).join(",")}`,
      names,
      label: names.map((name) => `.${name}`).join(", "),
      start: group.start,
      end: group.end,
      startLine: group.line,
      endLine: group.endLine,
      lines: group.endLine - group.line + 1,
    });
  }
  removals.sort((left, right) =>
    compareText(left.file, right.file) || left.start - right.start || compareText(left.subject, right.subject));
  skipped.sort(compareText);
  return { removals, skipped };
}

function validCssItem(action: Exclude<CssAction, "remove-css-class">, text: string, names: string[]): boolean {
  const trimmed = text.trim();
  if (action === "remove-css-token") {
    if (names.length !== 1) return false;
    const name = names[0] as string;
    if (!trimmed.startsWith(name)) return false;
    const rest = trimmed.slice(name.length).trimStart();
    return rest.startsWith(":") && !trimmed.includes("{") && !trimmed.includes("}");
  }
  if (action === "remove-keyframes") {
    return (
      (trimmed.startsWith("@keyframes ") || trimmed.startsWith("@-webkit-keyframes "))
      && trimmed.endsWith("}")
      && trimmed.includes("{")
    );
  }
  return trimmed.startsWith("@font-face") && trimmed.endsWith("}") && trimmed.includes("{");
}

function cssItemLabel(action: Exclude<CssAction, "remove-css-class">, name: string): string {
  if (action === "remove-keyframes") return `@keyframes ${name}`;
  if (action === "remove-font-face") return `@font-face ${name}`;
  return name;
}

function cssItemSubject(action: Exclude<CssAction, "remove-css-class">, file: string, name: string): string {
  if (action === "remove-keyframes") return `${file}#@keyframes ${name}`;
  if (action === "remove-font-face") return `${file}#@font-face ${name}`;
  return `${file}#${name}`;
}

/**
 * Exact spans for unused keyframes, font faces, and custom-property tokens.
 *
 * The engine only emits a removal span when the definition owns its span as a
 * unit: a whole top-level at-rule or a declaration that owns its line. The
 * host re-checks the span text before editing so a stale report cannot remove
 * an unrelated block.
 */
export function cssItemRemovals(
  entries: StyleItem[],
  root: string,
  action: Exclude<CssAction, "remove-css-class">,
): { removals: CssRemoval[]; skipped: string[] } {
  const groups = new Map<string, { file: string; start: number; end: number; line: number; endLine: number; names: Set<string> }>();
  const skipped: string[] = [];
  for (const entry of entries) {
    if (!entry.deletable || !entry.removalSpan) {
      skipped.push(cssItemSubject(action, entry.file, entry.name));
      continue;
    }
    const span = entry.removalSpan;
    const key = `${entry.file}\u0000${span.start}\u0000${span.end}`;
    const existing = groups.get(key);
    if (existing) {
      existing.names.add(entry.name);
    } else {
      groups.set(key, {
        file: entry.file,
        start: span.start,
        end: span.end,
        line: Math.max(1, span.line),
        endLine: Math.max(1, span.endLine ?? span.line),
        names: new Set([entry.name]),
      });
    }
  }
  const removals: CssRemoval[] = [];
  for (const group of groups.values()) {
    const names = [...group.names].sort(compareText);
    const subject = names.map((name) => cssItemSubject(action, group.file, name)).join(",");
    let content: string;
    try {
      content = readFileSync(`${root}/${group.file}`, "utf8");
    } catch {
      skipped.push(subject);
      continue;
    }
    if (group.start < 0 || group.end > content.length || group.end <= group.start) {
      skipped.push(subject);
      continue;
    }
    const text = content.slice(group.start, group.end);
    if (!validCssItem(action, text, names)) {
      skipped.push(subject);
      continue;
    }
    removals.push({
      file: group.file,
      subject,
      names,
      label: names.map((name) => cssItemLabel(action, name)).join(", "),
      start: group.start,
      end: group.end,
      startLine: group.line,
      endLine: group.endLine,
      lines: group.endLine - group.line + 1,
    });
  }
  removals.sort((left, right) =>
    compareText(left.file, right.file) || left.start - right.start || compareText(left.subject, right.subject));
  skipped.sort(compareText);
  return { removals, skipped };
}

function plannedSpans(removals: CssRemoval[], snapshot: Snapshot): PlannedSpan[] {
  const byFile = new Map(snapshot.files.map((file) => [file.path, file]));
  return removals.map((removal) => {
    const lines = byFile.get(removal.file)?.lines ?? removal.endLine;
    return {
      file: removal.file,
      startLine: Math.max(1, removal.startLine),
      endLine: Math.max(1, Math.min(lines, removal.endLine)),
    };
  });
}

/**
 * `shrike clean --css|--css-token|--keyframes|--font-face` removes one class
 * of unused CSS definition that the engine marked with an exact removal span.
 * Global CSS stays advisory, and a shared selector is never split.
 * Verification runs in a branch worktree and reverts on any regression or
 * incomplete deletion.
 */
export async function cssCleanup(
  root: string,
  args: ParsedArgs,
  action: CssAction = "remove-css-class",
): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "help", "css", "css-token", "keyframes", "font-face",
    "in-place", "allow-dirty", "tier", "dry-run", "quiet",
  ]);
  const selected = (Object.entries(CSS_ACTION_FLAGS) as Array<[CssAction, string]>)
    .filter(([, flag]) => booleanFlag(args, flag));
  if (selected.length > 1) {
    throw new UsageError("choose one CSS action: --css, --css-token, --keyframes, or --font-face");
  }
  const flag = CSS_ACTION_FLAGS[action];
  const noun = action === "remove-css-class"
    ? "CSS rule"
    : action === "remove-css-token"
      ? "CSS token"
      : action === "remove-keyframes"
        ? "keyframes block"
        : "font-face rule";
  if (
    hasFlag(args, "base") || booleanFlag(args, "all") || booleanFlag(args, "session")
    || booleanFlag(args, "deps") || booleanFlag(args, "members") || booleanFlag(args, "flags")
    || booleanFlag(args, "with") || booleanFlag(args, "tests") || booleanFlag(args, "routes")
  ) {
    throw new UsageError(`--${flag} is a current-state action; it cannot be combined with --base, --all, --session, --with, --tests, --deps, --members, --flags, or --routes`);
  }
  if (booleanFlag(args, "in-place")) {
    throw new UsageError(`--${flag} always verifies in a worktree; --in-place is not supported`);
  }
  const config = await loadConfig(root);
  if (isDirty(root) && !config.verification.allowDirty) {
    throw new UsageError(`clean --${flag} requires a clean working tree`);
  }
  const tier: VerificationTier = parseTier(stringFlag(args, "tier"), config.verification.tier);
  const snapshot = await analyze(root, config);
  const report = await requestEngine<StyleReport>("style", {
    root,
    config: engineConfig(config),
    cacheDir: cacheDirectory(root, config),
    options: {
      scope: config.analysis.styling.scope,
      allowUnused: false,
    },
  });
  const { removals, skipped } = action === "remove-css-class"
    ? cssRemovals(report, root)
    : action === "remove-css-token"
      ? cssItemRemovals(report.unusedTokens, root, action)
      : action === "remove-keyframes"
        ? cssItemRemovals(report.unusedKeyframes, root, action)
        : cssItemRemovals(report.unusedFontFaces, root, action);
  if (removals.length === 0) {
    if (booleanFlag(args, "json")) {
      writeJson({
      scope: "current",
        action,
        removals: [],
        skipped,
        outcome: "clean",
        receipts: [],
      });
    } else {
      writeHuman(`Shrike: no safe ${noun} removals to apply.`);
      if (skipped.length > 0) {
        writeHuman(`  ${skipped.length} definition(s) stayed advisory (no exact removal span).`);
      }
    }
    return ExitCode.OK;
  }
  if (booleanFlag(args, "dry-run")) {
    if (booleanFlag(args, "json")) {
      writeJson({ scope: "current", action, removals, skipped });
    } else {
      writeHuman(`Shrike: ${removals.length} verified ${noun} removal(s)`);
      for (const removal of removals) {
        writeHuman(`  ${removal.file}:${removal.startLine}  ${removal.label}  (${removal.lines} line(s))`);
      }
      if (skipped.length > 0) writeHuman(`  ${skipped.length} definition(s) stayed advisory.`);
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
  const actionSuffix = CSS_ACTION_SUFFIX[action];
  const branch = action === "remove-css-class"
    ? `${config.pr.branchPrefix}-css-${suffix}`
    : `${config.pr.branchPrefix}-css-${actionSuffix}-${suffix}`;
  const batchId = action === "remove-css-class"
    ? `batch_css_${suffix}`
    : `batch_css_${actionSuffix}_${suffix}`;
  const subjects = removals.map((removal) => removal.subject);
  const files = [...new Set(removals.map((removal) => removal.file))].sort(compareText);
  const result = await runCurrentStateAction({
    root,
    head,
    graphHash: snapshot.graphHash,
    config,
    branch,
    batchId,
    action: action,
    symbols: subjects,
    files: files,
    checks,
    planned: plannedSpans(removals, snapshot),
    apply: (workingRoot) => removeSpans(workingRoot, removals).lines,
    evidence: removals.map((removal) => ({
      kind: "css-usage",
      status: "supports" as const,
      coverage: "complete" as const,
      detail: `${removal.label} in ${removal.file} has no reference`,
    })),
    gaps: [{
      kind: "visual-verification",
      reason: "Shrike does not invent a screenshot diff; configured build and route checks are the verification",
    }],
    rejectionReason: `CSS ${noun} removal regressed a check`,
    commitMessage: `shrike: remove ${removals.length} unused ${noun} definition(s) (${batchId})`,
  });
  if (result.outcome === "rejected") {
    if (booleanFlag(args, "json")) {
      writeJson({
      scope: "current",
      action,
      removals,
      skipped,
        outcome: "rejected",
        receipts: [relative(root, result.receiptPath)],
      });
    } else {
      writeHuman(
        `Shrike: CSS removal rejected by ${result.rejected.map((item) => item.check).join(", ")}; changes reverted.`,
      );
    }
    return ExitCode.FINDINGS;
  }
  if (booleanFlag(args, "json")) {
    writeJson({
      scope: "current",
      action,
      removals,
      skipped,
      outcome: "verified",
      receipts: [relative(root, result.receiptPath)],
    });
  } else {
    writeHuman(`Verified ${batchId}: removed ${removals.length} unused ${noun} definition(s).`);
  }
  return ExitCode.OK;
}
