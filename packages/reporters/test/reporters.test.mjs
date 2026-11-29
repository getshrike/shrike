import test from "node:test";
import assert from "node:assert/strict";

import {
  escapeAnnotationData,
  escapeAnnotationProperty,
  renderCodeClimate,
  renderGitHubAnnotations,
  renderGitLabCodeQuality,
  renderReportFormat,
  renderSarif,
  reportFindings,
  toSarif,
} from "../src/index.ts";

const report = {
  schemaVersion: "1.1",
  mode: "current",
  candidates: [
    {
      id: "cand:0123456789abcdef",
      kind: "unused-export",
      subject: "src/dead file.ts#gone",
      confidence: "proven",
      action: "delete-symbol",
      impact: { lines: 4 },
      gaps: [],
    },
    {
      id: "cand:fedcba9876543210",
      kind: "unused-dependency",
      subject: "package.json#left-pad@1.3.0",
      confidence: "probable",
      action: "remove-dependency",
      gaps: [{ kind: "lockfile", reason: "lockfile must be regenerated" }],
    },
    {
      id: "cand:aaaabbbbccccdddd",
      kind: "unused-member",
      subject: "src/live.ts#secret",
      confidence: "blocked",
      action: "remove-member",
      gaps: [],
    },
  ],
};

test("findings project candidates with stable fingerprints and sorted files", () => {
  const findings = reportFindings(report);
  assert.deepEqual(findings.map((finding) => finding.file), [
    "package.json",
    "src/dead file.ts",
    "src/live.ts",
  ]);
  assert.equal(findings[0].fingerprint, "fedcba9876543210");
  assert.equal(findings[0].level, "note");
  assert.equal(findings[1].level, "warning");
  assert.equal(findings[1].message, "delete-symbol unused-export for gone (proven)");
});

test("SARIF is deterministic, valid 2.1.0, and preserves the candidate", () => {
  const first = renderSarif(report);
  const second = renderSarif(report);
  assert.equal(first, second);
  const log = JSON.parse(first);
  assert.equal(log.version, "2.1.0");
  assert.equal(log.runs.length, 1);
  assert.deepEqual(log.runs[0].tool.driver.rules.map((rule) => rule.id), [
    "unused-dependency",
    "unused-export",
    "unused-member",
  ]);
  const result = log.runs[0].results.find((entry) => entry.ruleId === "unused-export");
  assert.equal(result.locations[0].physicalLocation.artifactLocation.uri, "src/dead%20file.ts");
  assert.equal(result.partialFingerprints["shrike/v1"], "0123456789abcdef");
  assert.equal(result.properties.candidate, "cand:0123456789abcdef");
});

test("CodeClimate and GitLab project the same findings", () => {
  const climate = JSON.parse(renderCodeClimate(report));
  assert.equal(climate.length, 3);
  assert.equal(climate[1].check_name, "unused-export");
  assert.equal(climate[1].severity, "major");
  assert.deepEqual(climate[1].location, {
    path: "src/dead file.ts",
    lines: { begin: 1, end: 1 },
  });
  const gitlab = JSON.parse(renderGitLabCodeQuality(report));
  assert.equal(gitlab.length, 3);
  assert.equal(gitlab[1].fingerprint, "0123456789abcdef");
  assert.equal(gitlab[2].severity, "info");
});

test("GitHub annotations escape data and properties", () => {
  assert.equal(escapeAnnotationData("a%b\r\nc"), "a%25b%0D%0Ac");
  assert.equal(escapeAnnotationProperty("a:b,c%"), "a%3Ab%2Cc%25");
  const lines = renderGitHubAnnotations(report).trimEnd().split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^::notice /);
  assert.match(lines[1], /^::warning file=src\/dead file\.ts,line=1,col=1,endLine=1,endColumn=1,title=unused-export,candidate=cand%3A0123456789abcdef::/);
});

test("grouped reports without candidates still produce findings", () => {
  const findings = reportFindings({
    groups: [{
      items: [{
        id: "cand:1111111111111111",
        kind: "symbol",
        path: "src/a.ts",
        symbol: "src/a.ts#a",
        lines: 3,
        reason: "no-witness",
        confidence: "certain",
      }],
    }],
    dependencies: [{ package: "app", directory: "", name: "left-pad", kind: "unused" }],
    diagnostics: { groups: [{ category: "parse", code: "parse_error", count: 2, actionable: true, files: ["src/a.ts"] }] },
  });
  assert.deepEqual(findings.map((finding) => finding.ruleId), [
    "dependency-unused",
    "parse_error",
    "report-symbol",
  ]);
  assert.equal(renderReportFormat(report, "sarif"), renderSarif(report));
  assert.equal(toSarif(report).runs[0].results.length, 3);
});

test("dependency findings trim every trailing slash from the directory", () => {
  const findings = reportFindings({
    groups: [],
    dependencies: [{ package: "app", directory: "packages/app///", name: "left-pad", kind: "unused" }],
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].file, "packages/app/package.json");
});

test("a long trailing slash run in a dependency directory is linear", { timeout: 2000 }, () => {
  const directory = `packages/app${"/".repeat(20000)}`;
  const findings = reportFindings({
    groups: [],
    dependencies: [{ package: "app", directory, name: "left-pad", kind: "unused" }],
  });
  assert.equal(findings[0].file, "packages/app/package.json");
});
