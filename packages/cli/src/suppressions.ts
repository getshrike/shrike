/**
 * Source suppressions.
 *
 * `// shrike-ignore-next-line <kind> -- <reason>` and
 * `// shrike-ignore-file <kind> -- <reason>` are parsed host-side. A
 * suppression can only hide a candidate the engine already proved; it can
 * never hide an unknown edge. A suppression without a reason is reported, not
 * silently accepted.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { CleanupCandidate, CleanupProjection, Diagnostic } from "@shrike/protocol";
import { compareText } from "./report/format.ts";

export interface Suppression {
  file: string;
  line: number;
  scope: "next-line" | "file";
  kinds: string[];
  reason: string | null;
  text: string;
}

export interface SuppressionMatch {
  suppression: Suppression;
  candidates: string[];
}

export interface SuppressionsReport {
  schemaVersion: "1.0";
  kind: "suppressions";
  suppressions: Array<Suppression & { matched: string[]; stale: boolean }>;
  summary: {
    total: number;
    matched: number;
    stale: number;
    missingReason: number;
  };
}

const SUPPRESSION = /shrike-ignore-(next-line|file)\s+([A-Za-z0-9_*,-]+)(?:\s*--\s*(.*))?/;

export function parseSuppressions(root: string, files: string[]): Suppression[] {
  const contents = new Map<string, string>();
  for (const file of files) {
    try {
      contents.set(file, readFileSync(join(root, file), "utf8"));
    } catch {
      // A missing file has no suppressions.
    }
  }
  return parseSuppressionsFromText(files, contents);
}

/** Parse suppressions from source text already loaded from a base revision. */
export function parseSuppressionsFromText(
  files: readonly string[],
  contents: ReadonlyMap<string, string>,
): Suppression[] {
  const suppressions: Suppression[] = [];
  for (const file of [...files].sort()) {
    const content = contents.get(file);
    if (content === undefined) continue;
    const lines = content.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const match = SUPPRESSION.exec(lines[index] ?? "");
      if (!match) continue;
      const reason = match[3]?.trim() ?? "";
      suppressions.push({
        file,
        line: index + 1,
        scope: match[1] === "file" ? "file" : "next-line",
        kinds: match[2]!.split(",").map((kind) => kind.trim()).filter(Boolean).sort(),
        reason: reason.length > 0 ? reason : null,
        text: (lines[index] ?? "").trim(),
      });
    }
  }
  return suppressions;
}

export function applySuppressions(
  projection: CleanupProjection,
  suppressions: Suppression[],
  symbolLines: ReadonlyMap<string, number>,
): { candidates: CleanupCandidate[]; report: SuppressionsReport } {
  const matches = new Map<Suppression, string[]>();
  for (const suppression of suppressions) matches.set(suppression, []);
  const kept: CleanupCandidate[] = [];
  for (const candidate of projection.candidates) {
    const file = candidateFile(candidate.subject);
    const line = candidateLine(candidate.subject, symbolLines);
    const matching = suppressions.filter((suppression) =>
      suppression.file === file &&
      suppressionMatchesLine(suppression, line) &&
      suppression.kinds.some((kind) => kind === "*" || kind === candidate.kind));
    if (matching.length === 0) {
      kept.push(candidate);
      continue;
    }
    for (const suppression of matching) matches.get(suppression)!.push(candidate.id);
  }
  const records = suppressions.map((suppression) => {
    const matched = matches.get(suppression) ?? [];
    return { ...suppression, matched, stale: matched.length === 0 };
  });
  return {
    candidates: kept,
    report: {
      schemaVersion: "1.0",
      kind: "suppressions",
      suppressions: records,
      summary: {
        total: records.length,
        matched: records.filter((record) => record.matched.length > 0).length,
        stale: records.filter((record) => record.stale).length,
        missingReason: records.filter((record) => record.reason === null).length,
      },
    },
  };
}

function suppressionMatchesLine(suppression: Suppression, line: number): boolean {
  return suppression.scope === "file" || suppression.line + 1 === line;
}

function candidateFile(subject: string): string {
  const hash = subject.indexOf("#");
  if (hash >= 0) return subject.slice(0, hash);
  return subject;
}

function candidateLine(subject: string, symbolLines: ReadonlyMap<string, number>): number {
  return symbolLines.get(subject) ?? 1;
}

export function symbolLineMap(symbols: Array<{ key: string; span: { line: number } }>): Map<string, number> {
  return new Map(symbols.map((symbol) => [symbol.key, symbol.span.line]));
}

function suppressionIdentity(suppression: Suppression): string {
  return [
    suppression.file,
    suppression.scope,
    suppression.kinds.join(","),
    suppression.text,
  ].join("\u0000");
}

/**
 * Warn when a change adds a suppression for a finding it also introduces.
 *
 * The rule is advisory: it never changes the delta exit code. A suppression is
 * new when the same comment did not exist at base; it matches when it covers a
 * newly dead symbol at the next line (or a newly dead file for file scope).
 */
export function addedSuppressionWarnings(
  base: Suppression[],
  head: Suppression[],
  newlyDead: Array<{ symbol: string; file: string }>,
  newlyDeadFiles: string[],
  symbolLines: ReadonlyMap<string, number>,
): Diagnostic[] {
  const known = new Set(base.map(suppressionIdentity));
  const warnings: Diagnostic[] = [];
  for (const suppression of head) {
    if (known.has(suppressionIdentity(suppression))) continue;
    const symbols = newlyDead
      .filter((item) => {
        if (item.file !== suppression.file) return false;
        if (!suppression.kinds.some((kind) => kind === "*" || kind === "unused-export")) {
          return false;
        }
        const line = symbolLines.get(item.symbol);
        return suppression.scope === "file" || (line !== undefined && suppression.line + 1 === line);
      })
      .map((item) => item.symbol)
      .sort();
    const fileMatch = newlyDeadFiles.includes(suppression.file)
      && suppression.kinds.some((kind) => kind === "*" || kind === "unused-file");
    if (symbols.length === 0 && !fileMatch) continue;
    const subjects = symbols.length > 0 ? symbols.join(", ") : suppression.file;
    warnings.push({
      severity: "warning",
      category: "other",
      actionable: true,
      code: "added-suppression",
      message:
        `new suppression ${suppression.file}:${suppression.line} hides ${subjects} introduced by this change`,
      file: suppression.file,
    });
  }
  return warnings.sort((left, right) =>
    compareText(left.file!, right.file!) || compareText(left.message, right.message));
}
