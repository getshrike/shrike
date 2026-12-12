/**
 * Deletion coverage.
 *
 * A passing check does not prove the code was removed. This module compares a
 * unified diff to the spans the plan said would disappear. It is intentionally
 * conservative: a batch that retains planned lines under a guard fails even
 * when every check is green.
 */

export type DeletionVerdict =
  | "complete"
  | "incomplete-deletion"
  | "guard-and-go"
  | "out-of-scope-deletion";

export interface PlannedSpan {
  file: string;
  startLine: number;
  endLine: number;
  /**
   * A mid-line removal rewrites a boundary line instead of deleting it. The
   * line still counts toward `plannedLines`, but coverage does not require a
   * pure deletion for it. `if (true) { live } else { dead }` removes only the
   * alternate, which leaves the consequent's closing brace on the same line.
   */
  partialStart?: boolean;
  partialEnd?: boolean;
}

export interface OutOfScopeDetail {
  file: string;
  line: number;
  text: string;
}

export interface DeletionCoverage {
  plannedLines: number;
  removedLines: number;
  retainedLines: number;
  addedLines: number;
  outOfScopeLines: number;
  verdict: DeletionVerdict;
  /** The offending removed lines when the verdict is out-of-scope (capped). */
  outOfScopeDetails?: OutOfScopeDetail[];
}

const GUARD_PATTERN = /(?:^|\s)(?:if\s*\(|try\s*\{|catch\s*\(|\?\?|\|\||fallback|deprecated)/;

function normalizePath(value: string): string {
  return value.replace(/^[ab]\//, "").replace(/\\/g, "/");
}

/**
 * Measure a git unified diff against planned line spans.
 *
 * `planned` spans use 1-based lines in the pre-deletion file, matching
 * `git diff -U0` hunk headers.
 */
export function measureDeletion(
  patch: string,
  planned: PlannedSpan[],
  fileScope?: ReadonlySet<string>,
): DeletionCoverage {
  const spans = new Map<string, PlannedSpan[]>();
  for (const span of planned) {
    const list = spans.get(span.file) ?? [];
    list.push(span);
    spans.set(span.file, list);
  }
  let plannedLines = 0;
  let requiredLines = 0;
  const mergeRanges = (ranges: Array<{ start: number; end: number }>): number => {
    let total = 0;
    let start = 0;
    let end = 0;
    for (const range of ranges.sort(
      (left, right) => left.start - right.start || left.end - right.end,
    )) {
      if (start === 0) {
        start = range.start;
        end = range.end;
        continue;
      }
      if (range.start <= end + 1) {
        end = Math.max(end, range.end);
        continue;
      }
      total += end - start + 1;
      start = range.start;
      end = range.end;
    }
    if (start !== 0) total += end - start + 1;
    return total;
  };
  for (const spansForFile of spans.values()) {
    plannedLines += mergeRanges(spansForFile.map((span) => {
      const spanStart = Math.max(1, span.startLine);
      return { start: spanStart, end: Math.max(spanStart, span.endLine) };
    }));
    requiredLines += mergeRanges(spansForFile.flatMap((span) => {
      const spanStart = Math.max(1, span.startLine);
      const spanEnd = Math.max(spanStart, span.endLine);
      const start = spanStart + (span.partialStart ? 1 : 0);
      const end = spanEnd - (span.partialEnd ? 1 : 0);
      return start <= end ? [{ start, end }] : [];
    }));
  }

  let file = "";
  let oldLine = 0;
  let removedLines = 0;
  let requiredRemovedLines = 0;
  let addedLines = 0;
  let outOfScopeLines = 0;
  let guarded = false;
  const outOfScopeDetails: OutOfScopeDetail[] = [];

  const inPlannedSpan = (line: number): boolean =>
    (spans.get(file) ?? []).some((span) => line >= span.startLine && line <= span.endLine);
  const inRequiredSpan = (line: number): boolean =>
    (spans.get(file) ?? []).some((span) => {
      const start = Math.max(1, span.startLine) + (span.partialStart ? 1 : 0);
      const end = Math.max(span.startLine, span.endLine) - (span.partialEnd ? 1 : 0);
      return line >= start && line <= end;
    });
  // Removing a declaration also removes the blank line that separated it from
  // its neighbours. That whitespace is collateral, not an out-of-scope edit.
  const blankAdjacentToPlan = (line: number): boolean =>
    (spans.get(file) ?? []).some(
      (span) => line === span.startLine - 1 || line === span.endLine + 1,
    );

  // A deletion batch also rewrites the import/re-export lines that named the
  // removed symbols in the same hunk. Those rewrites are collateral of the
  // planned removal, not scope creep — but only inside a hunk that actually
  // removes a planned line; the same edit alone stays out of scope.
  const IMPORT_LINE = /^\s*(?:import\b|export\s*(?:\{[^}]*\}|\*)\s*from\b)/;
  let hunk: Array<{ raw: string; line: number }> = [];
  const recordOutOfScope = (line: number, text: string): void => {
    outOfScopeLines += 1;
    if (outOfScopeDetails.length < 10) {
      outOfScopeDetails.push({ file, line, text: text.trim().slice(0, 120) });
    }
  };
  const flushHunk = (): void => {
    if (hunk.length === 0) return;
    const hasPlannedRemoval = fileScope === undefined
      && hunk.some((entry) => entry.raw.startsWith("-") && inPlannedSpan(entry.line));
    for (const { raw, line } of hunk) {
      if (raw.startsWith("-")) {
        const text = raw.slice(1);
        // Whole-file actions have no planned spans: a removed line is in scope
        // only when it belongs to a file the action named. Scope is an explicit
        // input, never inferred from the patch itself.
        if (fileScope !== undefined) {
          if (fileScope.has(file)) {
            removedLines += 1;
            requiredRemovedLines += 1;
          } else {
            recordOutOfScope(line, text);
          }
        } else if (inPlannedSpan(line)) {
          removedLines += 1;
          if (inRequiredSpan(line)) requiredRemovedLines += 1;
        } else if (text.trim() === "" && (blankAdjacentToPlan(line) || hasPlannedRemoval)) {
          removedLines += 1;
        } else if (hasPlannedRemoval && IMPORT_LINE.test(text)) {
          removedLines += 1;
        } else {
          recordOutOfScope(line, text);
        }
      } else if (raw.startsWith("+")) {
        addedLines += 1;
        if (GUARD_PATTERN.test(raw.slice(1))) guarded = true;
      }
    }
    hunk = [];
  };

  for (const raw of patch.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      flushHunk();
      // Equivalent to the old greedy `/^diff --git a\/(.+) b\/(.+)$/`, but
      // scanned linearly: the last ` b/` separates the new path from the old
      // one. A greedy `(.+) b/` backtracks quadratically on repeated ` b/`.
      const header = "diff --git a/";
      const rest = raw.startsWith(header) ? raw.slice(header.length) : "";
      // The greedy regex falls back to an earlier separator when the last
      // one leaves no new path, so do the same here.
      let split = rest.lastIndexOf(" b/");
      while (split > 0 && split + 3 >= rest.length) {
        split = rest.lastIndexOf(" b/", split - 1);
      }
      file = normalizePath(split > 0 && split + 3 < rest.length ? rest.slice(split + 3) : "");
      continue;
    }
    if (raw.startsWith("+++ ") || raw.startsWith("--- ")) continue;
    if (raw.startsWith("@@")) {
      flushHunk();
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (match) oldLine = Number.parseInt(match[1] ?? "0", 10);
      continue;
    }
    if (raw.startsWith("\\ No newline")) continue;
    if (raw.startsWith("-") || raw.startsWith("+") || raw.startsWith(" ")) {
      hunk.push({ raw, line: oldLine });
      if (!raw.startsWith("+")) oldLine += 1;
    }
  }
  flushHunk();

  if (fileScope !== undefined) {
    // Every in-scope removed line is both planned and required by definition,
    // so a complete file-scoped removal has no retained lines. Out-of-scope
    // lines still fail closed below.
    plannedLines = removedLines;
    requiredLines = removedLines;
  }
  const retainedLines = Math.max(0, requiredLines - requiredRemovedLines);
  let verdict: DeletionVerdict = "complete";
  if (outOfScopeLines > 0) verdict = "out-of-scope-deletion";
  else if (retainedLines > 0 && guarded) verdict = "guard-and-go";
  else if (plannedLines > 0 && removedLines === 0) verdict = "incomplete-deletion";
  else if (requiredLines > 0 && requiredRemovedLines / requiredLines < 0.95) {
    verdict = "incomplete-deletion";
  }
  return {
    plannedLines,
    removedLines,
    retainedLines,
    addedLines,
    outOfScopeLines,
    verdict,
    ...(outOfScopeDetails.length > 0 ? { outOfScopeDetails } : {}),
  };
}
