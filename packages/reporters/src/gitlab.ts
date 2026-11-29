import { reportFindings } from "./findings.ts";
import type { CleanupReportLike, Finding } from "./types.ts";

export interface GitLabCodeQualityIssue {
  description: string;
  check_name: string;
  fingerprint: string;
  severity: "info" | "minor" | "major" | "critical" | "blocker";
  location: {
    path: string;
    lines: { begin: number };
  };
}

function severity(finding: Finding): GitLabCodeQualityIssue["severity"] {
  if (finding.level === "warning") return "major";
  return finding.confidence === "probable" ? "minor" : "info";
}

/** Project findings into the GitLab Code Quality report format. */
export function toGitLabCodeQuality(report: CleanupReportLike): GitLabCodeQualityIssue[] {
  return reportFindings(report).map((finding) => ({
    description: finding.message,
    check_name: finding.ruleId,
    fingerprint: finding.fingerprint,
    severity: severity(finding),
    location: {
      path: finding.file,
      lines: { begin: finding.startLine },
    },
  }));
}

export function renderGitLabCodeQuality(report: CleanupReportLike): string {
  return `${JSON.stringify(toGitLabCodeQuality(report), null, 2)}\n`;
}
