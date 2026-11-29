import { reportFindings } from "./findings.ts";
import type { CleanupReportLike, Finding } from "./types.ts";

export interface CodeClimateIssue {
  type: "issue";
  check_name: string;
  description: string;
  categories: ["Bug Risk"];
  location: {
    path: string;
    lines: { begin: number; end: number };
  };
  severity: "info" | "minor" | "major" | "critical";
  fingerprint: string;
}

function severity(finding: Finding): CodeClimateIssue["severity"] {
  if (finding.level === "warning") return "major";
  return finding.confidence === "probable" ? "minor" : "info";
}

/** Project findings into the CodeClimate JSON issue format. */
export function toCodeClimate(report: CleanupReportLike): CodeClimateIssue[] {
  return reportFindings(report).map((finding) => ({
    type: "issue",
    check_name: finding.ruleId,
    description: finding.message,
    categories: ["Bug Risk"],
    location: {
      path: finding.file,
      lines: { begin: finding.startLine, end: finding.endLine },
    },
    severity: severity(finding),
    fingerprint: finding.fingerprint,
  }));
}

export function renderCodeClimate(report: CleanupReportLike): string {
  return `${JSON.stringify(toCodeClimate(report), null, 2)}\n`;
}
