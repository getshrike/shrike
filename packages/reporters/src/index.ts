export type {
  CleanupReportLike,
  Finding,
  ReporterCandidate,
  ReporterDependency,
  ReporterDiagnosticGroup,
  ReporterGroup,
  ReporterItem,
} from "./types.ts";
export { reportFindings } from "./findings.ts";
export { toSarif, renderSarif, type SarifLog } from "./sarif.ts";
export {
  toCodeClimate,
  renderCodeClimate,
  type CodeClimateIssue,
} from "./codeclimate.ts";
export {
  toGitLabCodeQuality,
  renderGitLabCodeQuality,
  type GitLabCodeQualityIssue,
} from "./gitlab.ts";
export {
  toGitHubAnnotations,
  renderGitHubAnnotations,
  escapeAnnotationData,
  escapeAnnotationProperty,
} from "./github.ts";

import { renderCodeClimate } from "./codeclimate.ts";
import { renderGitHubAnnotations } from "./github.ts";
import { renderGitLabCodeQuality } from "./gitlab.ts";
import { renderSarif } from "./sarif.ts";
import type { CleanupReportLike } from "./types.ts";

export type ReporterFormat = "sarif" | "codeclimate" | "gitlab" | "github";

/** Render one report in a supported machine format. */
export function renderReportFormat(
  report: CleanupReportLike,
  format: ReporterFormat,
): string {
  switch (format) {
    case "sarif":
      return renderSarif(report);
    case "codeclimate":
      return renderCodeClimate(report);
    case "gitlab":
      return renderGitLabCodeQuality(report);
    case "github":
      return renderGitHubAnnotations(report);
  }
}
