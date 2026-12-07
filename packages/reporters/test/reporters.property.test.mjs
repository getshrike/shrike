import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  renderCodeClimate,
  renderGitHubAnnotations,
  renderGitLabCodeQuality,
  renderReportFormat,
  renderSarif,
  reportFindings,
  toSarif,
} from "../src/index.ts";

/**
 * Every reporter is a projection of one finding list. The property is that the
 * same report yields the same findings, fingerprints, severity, and counts in
 * every format, with no finding invented or dropped. Escaping is checked on
 * adversarial subjects because a newline in an annotation is a format break.
 */

function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const KINDS = ["unused-export", "unused-file", "unused-dependency", "unused-member"];
const ACTIONS = ["delete-symbol", "remove-file", "remove-dependency", "remove-member"];
const CONFIDENCES = ["proven", "strong", "certain", "probable", "blocked", "unknown"];
const ACTIONABLE = new Set(["proven", "strong", "certain"]);

function candidateId(seed, index) {
  return `cand:${(Math.imul(seed, 1_000_003) + index).toString(16).padStart(16, "0").slice(-16)}`;
}

function expectedFingerprint(candidate) {
  const id = candidate.id.slice(5);
  if (/^[0-9a-f]{16,}$/i.test(id)) return id.toLowerCase();
  return createHash("sha256")
    .update(`${candidate.kind}\0${candidate.subject}\0${candidate.action}`)
    .digest("hex")
    .slice(0, 32);
}

function candidateFor(seed, index, random) {
  const weird = seed % 7 === 0 && index === 0;
  return {
    id: candidateId(seed, index),
    kind: KINDS[Math.floor(random() * KINDS.length)],
    subject: weird
      ? "src/a b%c\r\nd.ts#sym%0A"
      : random() < 0.2
        ? `package.json#left-pad-${index}@1.0.0`
        : `src/f${index}.ts#sym${index}`,
    confidence: CONFIDENCES[Math.floor(random() * CONFIDENCES.length)],
    action: ACTIONS[Math.floor(random() * ACTIONS.length)],
    gaps: random() < 0.3 ? [{ kind: "lockfile", reason: "regenerate the lockfile" }] : [],
  };
}

test("candidates project to one canonical finding each with stable fingerprints", () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const random = generator(seed);
    const candidates = Array.from({ length: 1 + Math.floor(random() * 8) }, (_, index) =>
      candidateFor(seed, index, random));
    const report = { schemaVersion: "1.1", mode: "current", candidates };
    const findings = reportFindings(report);
    assert.deepEqual(reportFindings(report), findings, `seed ${seed}: deterministic`);
    assert.equal(findings.length, candidates.length, `seed ${seed}: count`);

    const byId = new Map(findings.map((finding) => [finding.candidate, finding]));
    for (const candidate of candidates) {
      const finding = byId.get(candidate.id);
      assert.ok(finding, `seed ${seed}: missing ${candidate.id}`);
      const hash = candidate.subject.indexOf("#");
      const file = hash <= 0 ? candidate.subject : candidate.subject.slice(0, hash);
      const symbol = hash <= 0 ? undefined : candidate.subject.slice(hash + 1);
      assert.equal(finding.file, file);
      assert.equal(finding.ruleId, candidate.kind);
      assert.equal(finding.level, ACTIONABLE.has(candidate.confidence) ? "warning" : "note");
      assert.equal(finding.startLine, 1);
      assert.equal(finding.fingerprint, expectedFingerprint(candidate));
      const reason = candidate.gaps?.[0]?.reason;
      assert.equal(
        finding.message,
        `${candidate.action} ${candidate.kind} for ${symbol ?? file} (${candidate.confidence}${reason ? `; ${reason}` : ""})`,
      );
    }
    for (let index = 1; index < findings.length; index += 1) {
      const left = findings[index - 1];
      const right = findings[index];
      const ordered = left.file < right.file
        || (left.file === right.file
          && (left.startLine < right.startLine
            || (left.startLine === right.startLine
              && (left.ruleId < right.ruleId
                || (left.ruleId === right.ruleId && left.message <= right.message)))));
      assert.ok(ordered, `seed ${seed}: findings are not canonical`);
    }
  }
});

test("all four formats preserve the same findings and fingerprints", () => {
  for (let seed = 1; seed <= 20; seed += 1) {
    const random = generator(seed + 200);
    const candidates = Array.from({ length: 1 + Math.floor(random() * 6) }, (_, index) =>
      candidateFor(seed, index, random));
    const report = { candidates };
    const findings = reportFindings(report);

    const sarif = toSarif(report);
    assert.deepEqual(JSON.parse(renderSarif(report)), sarif);
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs.length, 1);
    assert.equal(sarif.runs[0].results.length, findings.length);
    assert.deepEqual(
      sarif.runs[0].tool.driver.rules.map((rule) => rule.id),
      [...new Set(findings.map((finding) => finding.ruleId))].sort(),
    );
    for (const [index, finding] of findings.entries()) {
      const result = sarif.runs[0].results[index];
      assert.equal(result.ruleId, finding.ruleId);
      assert.equal(result.level, finding.level);
      assert.equal(result.partialFingerprints["shrike/v1"], finding.fingerprint);
      assert.equal(
        result.locations[0].physicalLocation.artifactLocation.uri,
        finding.file.replace(/\\/g, "/").replace(/^\.\//, "").split("/").map(encodeURIComponent).join("/"),
      );
    }

    const climate = JSON.parse(renderCodeClimate(report));
    assert.equal(climate.length, findings.length);
    const gitlab = JSON.parse(renderGitLabCodeQuality(report));
    assert.equal(gitlab.length, findings.length);
    for (const [index, finding] of findings.entries()) {
      for (const issue of [climate[index], gitlab[index]]) {
        assert.equal(issue.check_name, finding.ruleId);
        assert.equal(issue.description, finding.message);
        assert.equal(issue.fingerprint, finding.fingerprint);
        assert.equal(issue.location.path, finding.file);
        assert.equal(
          issue.severity,
          finding.level === "warning" ? "major" : finding.confidence === "probable" ? "minor" : "info",
        );
      }
    }

    const annotations = renderGitHubAnnotations(report);
    const lines = annotations === "" ? [] : annotations.trimEnd().split("\n");
    assert.equal(lines.length, findings.length);
    for (const [index, finding] of findings.entries()) {
      const line = lines[index];
      assert.match(line, finding.level === "warning" ? /^::warning / : /^::notice /);
      assert.equal(line.includes("\r"), false, `seed ${seed}: raw carriage return`);
      assert.equal(line.split("\n").length, 1, `seed ${seed}: raw newline`);
      assert.ok(line.includes(`file=${finding.file.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/:/g, "%3A").replace(/,/g, "%2C")}`));
      assert.ok(line.endsWith(finding.message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")));
    }

    assert.equal(renderReportFormat(report, "sarif"), renderSarif(report));
    assert.equal(renderReportFormat(report, "codeclimate"), renderCodeClimate(report));
    assert.equal(renderReportFormat(report, "gitlab"), renderGitLabCodeQuality(report));
    assert.equal(renderReportFormat(report, "github"), renderGitHubAnnotations(report));
  }
});

test("empty reports stay valid and empty in every format", () => {
  const report = { candidates: [] };
  assert.deepEqual(reportFindings(report), []);
  const sarif = JSON.parse(renderSarif(report));
  assert.equal(sarif.version, "2.1.0");
  assert.deepEqual(sarif.runs[0].results, []);
  assert.deepEqual(sarif.runs[0].tool.driver.rules, []);
  assert.deepEqual(JSON.parse(renderCodeClimate(report)), []);
  assert.deepEqual(JSON.parse(renderGitLabCodeQuality(report)), []);
  assert.equal(renderGitHubAnnotations(report), "");
});

test("grouped, dependency, and diagnostic fallbacks are all projected", () => {
  const report = {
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
    dependencies: [{ package: "app", directory: "packages/app/", name: "left-pad", kind: "unused" }],
    diagnostics: {
      groups: [{ category: "parse", code: "parse_error", count: 2, actionable: true, files: ["src/a.ts"] }],
    },
  };
  const findings = reportFindings(report);
  assert.deepEqual(findings.map((finding) => finding.ruleId), [
    "dependency-unused",
    "parse_error",
    "report-symbol",
  ]);
  assert.equal(findings[0].file, "packages/app/package.json");
  assert.equal(findings[2].candidate, "cand:1111111111111111");
  assert.equal(findings[2].fingerprint, "1111111111111111");
  assert.equal(reportFindings({ ...report, candidates: [] }).length, 3);
  assert.equal(reportFindings({ ...report, candidates: [{ id: "cand:2222222222222222", kind: "x", subject: "a#b", confidence: "proven", action: "delete-symbol" }] }).length, 1);
});
