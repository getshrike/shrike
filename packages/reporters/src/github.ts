import { reportFindings } from "./findings.ts";
import type { CleanupReportLike } from "./types.ts";

/** Escape a GitHub Actions annotation message. */
export function escapeAnnotationData(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** Escape a GitHub Actions annotation property. */
export function escapeAnnotationProperty(value: string): string {
  return escapeAnnotationData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

/** Project findings into GitHub Actions workflow annotations. */
export function toGitHubAnnotations(report: CleanupReportLike): string[] {
  return reportFindings(report)
    .filter((finding) => finding.file.length > 0)
    .map((finding) => {
      const command = finding.level === "warning" ? "warning" : "notice";
      const properties = [
        `file=${escapeAnnotationProperty(finding.file)}`,
        `line=${finding.startLine}`,
        `col=${finding.startColumn}`,
        `endLine=${finding.endLine}`,
        `endColumn=${finding.endColumn}`,
        `title=${escapeAnnotationProperty(finding.ruleId)}`,
      ];
      if (finding.candidate !== undefined) {
        properties.push(`candidate=${escapeAnnotationProperty(finding.candidate)}`);
      }
      return `::${command} ${properties.join(",")}::${escapeAnnotationData(finding.message)}`;
    });
}

export function renderGitHubAnnotations(report: CleanupReportLike): string {
  const lines = toGitHubAnnotations(report);
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}
