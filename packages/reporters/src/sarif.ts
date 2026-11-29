import { reportFindings } from "./findings.ts";
import type { CleanupReportLike, Finding } from "./types.ts";

interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  help: { text: string };
}

interface SarifResult {
  ruleId: string;
  level: Finding["level"];
  message: { text: string };
  locations: Array<{
    physicalLocation: {
      artifactLocation: { uri: string };
      region: {
        startLine: number;
        startColumn: number;
        endLine: number;
        endColumn: number;
      };
    };
  }>;
  partialFingerprints: { "shrike/v1": string };
  properties: {
    candidate?: string;
    subject?: string;
    action?: string;
    confidence?: string;
  };
}

export interface SarifLog {
  $schema: string;
  version: "2.1.0";
  runs: Array<{
    tool: {
      driver: {
        name: "Shrike";
        informationUri: string;
        rules: SarifRule[];
      };
    };
    results: SarifResult[];
  }>;
}

function label(ruleId: string): string {
  return ruleId
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function artifactUri(file: string): string {
  return file
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** Project findings into a deterministic SARIF 2.1.0 log. */
export function toSarif(report: CleanupReportLike): SarifLog {
  const findings = reportFindings(report);
  const rules = new Map<string, SarifRule>();
  for (const finding of findings) {
    if (!rules.has(finding.ruleId)) {
      rules.set(finding.ruleId, {
        id: finding.ruleId,
        name: label(finding.ruleId),
        shortDescription: { text: `${label(finding.ruleId)} cleanup candidate` },
        help: { text: "Run `shrike explain <candidate>` for evidence, gaps, and the verification plan." },
      });
    }
  }
  const sortedRules = [...rules.values()].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "Shrike",
            informationUri: "https://getshrike.dev",
            rules: sortedRules,
          },
        },
        results: findings.map((finding) => {
          const properties: SarifResult["properties"] = {};
          if (finding.candidate !== undefined) properties.candidate = finding.candidate;
          if (finding.subject !== undefined) properties.subject = finding.subject;
          if (finding.action !== undefined) properties.action = finding.action;
          if (finding.confidence !== undefined) properties.confidence = finding.confidence;
          return {
            ruleId: finding.ruleId,
            level: finding.level,
            message: { text: finding.message },
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: artifactUri(finding.file) },
                  region: {
                    startLine: finding.startLine,
                    startColumn: finding.startColumn,
                    endLine: finding.endLine,
                    endColumn: finding.endColumn,
                  },
                },
              },
            ],
            partialFingerprints: { "shrike/v1": finding.fingerprint },
            properties,
          };
        }),
      },
    ],
  };
}

export function renderSarif(report: CleanupReportLike): string {
  return `${JSON.stringify(toSarif(report), null, 2)}\n`;
}
