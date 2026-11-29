import { createHash } from "node:crypto";

import type {
  CleanupReportLike,
  Finding,
  ReporterCandidate,
  ReporterDependency,
  ReporterDiagnosticGroup,
  ReporterGroup,
} from "./types.ts";

const ACTIONABLE = new Set(["proven", "strong", "certain"]);

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function candidateFingerprint(candidate: ReporterCandidate): string {
  const id = candidate.id.startsWith("cand:") ? candidate.id.slice(5) : candidate.id;
  if (/^[0-9a-f]{16,}$/i.test(id)) return id.toLowerCase();
  return fingerprint(`${candidate.kind}\0${candidate.subject}\0${candidate.action}`);
}

/** Trim trailing slashes in linear time; `/\/+$/` backtracks on every slash. */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

function splitSubject(subject: string): { file: string; symbol?: string } {
  const hash = subject.indexOf("#");
  if (hash <= 0) return { file: subject };
  return { file: subject.slice(0, hash), symbol: subject.slice(hash + 1) };
}

function level(confidence: string): Finding["level"] {
  return ACTIONABLE.has(confidence) ? "warning" : "note";
}

function candidateFinding(candidate: ReporterCandidate): Finding {
  const { file, symbol } = splitSubject(candidate.subject);
  const reason = candidate.gaps?.[0]?.reason;
  const message = [
    `${candidate.action} ${candidate.kind}`,
    symbol ? `for ${symbol}` : `for ${file}`,
    `(${candidate.confidence}${reason ? `; ${reason}` : ""})`,
  ].join(" ");
  return {
    ruleId: candidate.kind,
    message,
    level: level(candidate.confidence),
    file,
    startLine: 1,
    startColumn: 1,
    endLine: 1,
    endColumn: 1,
    candidate: candidate.id,
    subject: candidate.subject,
    action: candidate.action,
    confidence: candidate.confidence,
    fingerprint: candidateFingerprint(candidate),
  };
}

function itemFinding(item: ReporterGroup["items"][number]): Finding {
  const file = item.path;
  const subject = item.symbol ?? item.name ?? file;
  return {
    ruleId: item.kind === "file" ? "unused-file" : `report-${item.kind}`,
    message: `${item.reason}: ${subject} (${item.confidence})`,
    level: ACTIONABLE.has(item.confidence) ? "warning" : "note",
    file,
    startLine: 1,
    startColumn: 1,
    endLine: 1,
    endColumn: 1,
    candidate: item.id,
    subject,
    confidence: item.confidence,
    fingerprint: item.id.startsWith("cand:")
      ? item.id.slice(5).toLowerCase()
      : fingerprint(`${item.kind}\0${file}\0${subject}\0${item.reason}`),
  };
}

function dependencyFinding(dependency: ReporterDependency): Finding {
  const file = dependency.directory
    ? `${trimTrailingSlashes(dependency.directory)}/package.json`
    : "package.json";
  const subject = `${dependency.package}#${dependency.name}`;
  return {
    ruleId: `dependency-${dependency.kind}`,
    message: `${dependency.kind} dependency ${dependency.name} in ${dependency.package}`,
    level: "note",
    file,
    startLine: 1,
    startColumn: 1,
    endLine: 1,
    endColumn: 1,
    subject,
    fingerprint: fingerprint(`dependency\0${file}\0${dependency.name}\0${dependency.kind}`),
  };
}

function diagnosticFinding(group: ReporterDiagnosticGroup): Finding {
  const file = group.files[0] ?? "";
  return {
    ruleId: group.code,
    message: `${group.category}: ${group.code} (${group.count} occurrence${group.count === 1 ? "" : "s"})`,
    level: group.actionable ? "warning" : "note",
    file,
    startLine: 1,
    startColumn: 1,
    endLine: 1,
    endColumn: 1,
    fingerprint: fingerprint(`diagnostic\0${group.category}\0${group.code}`),
  };
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Project a cleanup report into one deterministic finding list.
 *
 * Unified candidates win when present because they carry action, confidence,
 * and gaps. Reports without candidates fall back to grouped items, then
 * dependencies, then diagnostic groups.
 */
export function reportFindings(report: CleanupReportLike): Finding[] {
  const findings: Finding[] = [];
  if (report.candidates && report.candidates.length > 0) {
    for (const candidate of report.candidates) findings.push(candidateFinding(candidate));
  } else {
    for (const group of report.groups ?? []) {
      for (const item of group.items) findings.push(itemFinding(item));
    }
    for (const dependency of report.dependencies ?? []) {
      findings.push(dependencyFinding(dependency));
    }
    for (const group of report.diagnostics?.groups ?? []) {
      findings.push(diagnosticFinding(group));
    }
  }
  return findings.sort((left, right) =>
    compare(left.file, right.file)
    || left.startLine - right.startLine
    || compare(left.ruleId, right.ruleId)
    || compare(left.message, right.message)
    || compare(left.fingerprint, right.fingerprint));
}
