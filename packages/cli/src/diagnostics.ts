/**
 * Diagnostic classification.
 *
 * Diagnostics are facts the analysis could not use: an unparsed file, a
 * source import that did not resolve, a stale build, or a boundary leak. They
 * are not dead-code claims. Grouping them by cause keeps the signal visible
 * without turning a large repository's asset imports into alarm noise.
 */

import type { Diagnostic } from "@shrike/protocol";

import { compareText } from "./report/format.ts";

/** The producer declares category and actionable; the host does not infer them. */
export type DiagnosticLike = Pick<
  Diagnostic,
  | "category" | "actionable" | "code" | "severity" | "message" | "file"
  | "span" | "removalSpan"
>;

export interface DiagnosticGroup {
  category: string;
  severity: "error" | "warning" | "info";
  code: string;
  count: number;
  actionable: boolean;
  sample: string;
  files: string[];
}

export interface DiagnosticSummary {
  total: number;
  actionable: number;
  informational: number;
  bySeverity: { error: number; warning: number; info: number };
  byCode: Record<string, number>;
  groups: DiagnosticGroup[];
}

/** Member diagnostics the graph computes but does not turn into symbols. */
const MEMBER_CODES = new Set([
  "unused_class_member",
  "unused_enum_member",
  "unused_namespace_member",
]);

export interface MemberDiagnostic {
  code: string;
  file: string;
  line: number;
  name: string;
  message: string;
  /** An exact span makes the member removable by `clean --members`. */
  removable: boolean;
}

/** The engine puts the member name in the final backticked segment. */
export function memberName(message: string): string | null {
  const matches = [...message.matchAll(/`([^`]+)`/g)];
  return matches.at(-1)?.[1] ?? null;
}

/**
 * Format member diagnostics for scan output.
 *
 * The graph already emits one diagnostic per unused class member, enum member,
 * and namespace member. They are not symbols, so the scan candidate list never
 * contains them; this projection gives the human and JSON views the same
 * file, line, and name detail that `clean --members` uses.
 */
export function memberDiagnostics(items: DiagnosticLike[] = []): MemberDiagnostic[] {
  const members: MemberDiagnostic[] = [];
  for (const item of items) {
    if (!MEMBER_CODES.has(item.code) || item.file === undefined) continue;
    members.push({
      code: item.code,
      file: item.file,
      line: item.span?.line ?? 0,
      name: memberName(item.message) ?? "member",
      message: item.message,
      removable: item.removalSpan !== undefined,
    });
  }
  return members.sort(
    (left, right) =>
      compareText(left.file, right.file)
      || left.line - right.line
      || compareText(left.name, right.name)
      || compareText(left.code, right.code),
  );
}

/** Parse diagnostics stop the analysis from proving reachability. */
export function parseErrorCount(summary: DiagnosticSummary): number {
  return summary.groups
    .filter((group) => group.category === "parse")
    .reduce((total, group) => total + group.count, 0);
}

/** Group diagnostics by cause, severity, and code. Deterministic order. */
export function summarizeDiagnostics(items: DiagnosticLike[] = []): DiagnosticSummary {
  const bySeverity = { error: 0, warning: 0, info: 0 };
  const byCode: Record<string, number> = {};
  const groups = new Map<string, DiagnosticGroup>();
  for (const item of items) {
    byCode[item.code] = (byCode[item.code] ?? 0) + 1;
    if (item.severity === "error") bySeverity.error += 1;
    else if (item.severity === "warning") bySeverity.warning += 1;
    else bySeverity.info += 1;
    const { category, actionable } = item;
    const key = `${category}:${item.severity}:${item.code}`;
    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
      if (existing.files.length < 5 && item.file && !existing.files.includes(item.file)) {
        existing.files.push(item.file);
      }
    } else {
      groups.set(key, {
        category,
        severity: item.severity === "error" ? "error" : item.severity === "info" ? "info" : "warning",
        code: item.code,
        count: 1,
        actionable,
        sample: item.message,
        files: item.file ? [item.file] : [],
      });
    }
  }
  const ordered = [...groups.values()].sort(
    (a, b) =>
      Number(b.actionable) - Number(a.actionable) ||
      b.count - a.count ||
      compareText(a.category, b.category) ||
      compareText(a.code, b.code),
  );
  for (const group of ordered) group.files.sort();
  return {
    total: items.length,
    actionable: ordered.filter((group) => group.actionable).reduce((total, group) => total + group.count, 0),
    informational: ordered.filter((group) => !group.actionable).reduce((total, group) => total + group.count, 0),
    bySeverity,
    byCode,
    groups: ordered,
  };
}
