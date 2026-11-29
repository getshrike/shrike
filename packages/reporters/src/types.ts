/**
 * Structural input shared by every reporter.
 *
 * Reporters are projections only: they never run analysis and never create a
 * finding. The CLI passes the cleanup report, whose candidate model already
 * carries the evidence, confidence, and action.
 */

export interface ReporterCandidate {
  id: string;
  kind: string;
  subject: string;
  confidence: string;
  action: string;
  impact?: { lines?: number };
  risk?: { publicApi?: boolean };
  gaps?: Array<{ kind: string; reason: string }>;
}

export interface ReporterItem {
  id: string;
  kind: string;
  path: string;
  symbol?: string;
  name?: string;
  lines: number;
  reason: string;
  confidence: string;
}

export interface ReporterGroup {
  items: ReporterItem[];
}

export interface ReporterDependency {
  package: string;
  directory: string;
  name: string;
  kind: string;
}

export interface ReporterDiagnosticGroup {
  category: string;
  code: string;
  count: number;
  actionable: boolean;
  files: string[];
}

export interface CleanupReportLike {
  schemaVersion?: string;
  mode?: string;
  summary?: unknown;
  candidates?: ReporterCandidate[];
  groups?: ReporterGroup[];
  dependencies?: ReporterDependency[];
  diagnostics?: { groups?: ReporterDiagnosticGroup[] };
}

export interface Finding {
  /** Stable rule identifier: the candidate kind, or a report category. */
  ruleId: string;
  message: string;
  /** `error`, `warning`, or `note`, matching SARIF's result levels. */
  level: "error" | "warning" | "note";
  file: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  /** Candidate ID when the finding came from the unified model. */
  candidate?: string;
  subject?: string;
  action?: string;
  confidence?: string;
  /** Stable content-derived fingerprint for CodeClimate and GitLab. */
  fingerprint: string;
}
