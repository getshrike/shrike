import type { CleanupCandidate, ScanResult } from "./scan.ts";

export interface LspDiagnostic {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  severity: 1 | 2 | 3 | 4;
  code: string;
  source: "shrike";
  message: string;
  data: {
    candidate: string;
    subject: string;
    action: string;
    confidence: string;
    evidence: string[];
    gaps: string[];
  };
}

export interface FileDiagnostics {
  file: string;
  diagnostics: LspDiagnostic[];
}

function splitSubject(subject: string): string {
  const hash = subject.indexOf("#");
  return hash > 0 ? subject.slice(0, hash) : subject;
}

function severity(confidence: string): 1 | 2 | 3 | 4 {
  if (confidence === "proven" || confidence === "strong") return 2;
  if (confidence === "probable") return 3;
  return 3;
}

function spanFor(result: ScanResult, candidate: CleanupCandidate): { line: number; endLine: number } {
  const symbol = result.snapshot.symbols.find((entry) => entry.key === candidate.subject);
  const line = Math.max(1, symbol?.span?.line ?? 1);
  const endLine = Math.max(line, symbol?.span?.endLine ?? line + Math.max(1, candidate.impact.lines) - 1);
  return { line, endLine };
}

/** Project cleanup candidates into LSP diagnostics grouped by file. */
export function candidatesToDiagnostics(result: ScanResult): FileDiagnostics[] {
  const byFile = new Map<string, LspDiagnostic[]>();
  for (const candidate of result.cleanup.candidates) {
    const file = splitSubject(candidate.subject);
    if (file.length === 0) continue;
    const { line, endLine } = spanFor(result, candidate);
    const diagnostic: LspDiagnostic = {
      range: {
        start: { line: line - 1, character: 0 },
        end: { line: endLine - 1, character: 0 },
      },
      severity: severity(candidate.confidence),
      code: candidate.kind,
      source: "shrike",
      message: `${candidate.action} ${candidate.kind} (${candidate.confidence})`,
      data: {
        candidate: candidate.id,
        subject: candidate.subject,
        action: candidate.action,
        confidence: candidate.confidence,
        evidence: candidate.evidence.map((item) => `${item.kind}: ${item.detail}`),
        gaps: candidate.gaps.map((item) => `${item.kind}: ${item.reason}`),
      },
    };
    const existing = byFile.get(file);
    if (existing) existing.push(diagnostic);
    else byFile.set(file, [diagnostic]);
  }
  return [...byFile.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([file, diagnostics]) => ({
      file,
      diagnostics: diagnostics.sort((left, right) =>
        left.range.start.line - right.range.start.line
        || (left.code < right.code ? -1 : left.code > right.code ? 1 : 0)
        || (left.data.candidate < right.data.candidate ? -1 : left.data.candidate > right.data.candidate ? 1 : 0)),
    }));
}

/** Find candidates whose range intersects an LSP range. */
export function candidatesAt(
  result: ScanResult,
  file: string,
  startLine: number,
  endLine: number,
): CleanupCandidate[] {
  const candidates = candidatesToDiagnostics(result).find((entry) => entry.file === file);
  if (!candidates) return [];
  const subjects = new Set(
    candidates.diagnostics
      .filter((diagnostic) =>
        diagnostic.range.start.line <= endLine && diagnostic.range.end.line >= startLine)
      .map((diagnostic) => diagnostic.data.candidate),
  );
  return result.cleanup.candidates.filter((candidate) => subjects.has(candidate.id));
}
