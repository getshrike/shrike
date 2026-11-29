import test from "node:test";
import assert from "node:assert/strict";

import { renderBadge } from "../src/commands/badge.ts";
import { renderDashboard } from "../src/commands/dashboard.ts";

const summary = {
  analyzedFiles: 2,
  analyzedLines: 100,
  removableFiles: 1,
  removableSymbols: 2,
  removableExports: 2,
  removableLines: 10,
  deadWeightBasisPoints: 250,
  unusedDependencies: 1,
  protectedItems: 0,
  uncountedRemovableSymbols: 0,
  diagnostics: { total: 0, actionable: 0, informational: 0 },
};

const report = {
  schemaVersion: "1.1",
  mode: "current",
  base: null,
  head: { commit: "abc", dirty: false },
  summary,
  groups: [],
  protected: [],
  dependencies: [{
    package: "app",
    directory: "",
    name: "<script>alert(1)</script>",
    kind: "unused",
    advisory: true,
  }],
  diagnostics: { total: 0, actionable: 0, informational: 0, groups: [] },
  candidates: [{
    id: "cand:0123456789abcdef",
    kind: "unused-export",
    subject: "src/a.ts#</script>",
    confidence: "proven",
    action: "delete-symbol",
    impact: { lines: 4 },
    evidence: [],
    gaps: [],
    risk: { publicApi: false, runtimeHot: false, testCoverage: "unknown" },
    verification: { checks: [], tests: [], removalAssertion: false, requireEvidence: [], bisect: true },
  }],
};

test("badge is deterministic, self-contained SVG with escaped text", () => {
  const first = renderBadge({ basisPoints: 250, removableLines: 10, candidates: 1 }, "a&b");
  const second = renderBadge({ basisPoints: 250, removableLines: 10, candidates: 1 }, "a&b");
  assert.equal(first, second);
  assert.match(first, /^<svg /);
  assert.match(first, /2\.50% dead/);
  assert.match(first, /a&amp;b/);
  assert.ok(!first.includes("a&b"));
});

test("dashboard is deterministic and escapes report text", () => {
  const first = renderDashboard(report);
  const second = renderDashboard(report);
  assert.equal(first, second);
  assert.match(first, /^<!doctype html>/);
  assert.match(first, /2\.50%<\/b><span>dead weight/);
  assert.ok(!first.includes("<script>alert(1)</script>"));
  assert.ok(first.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(first.includes("src/a.ts#&lt;/script&gt;"));
});

test("dashboard renders empty states", () => {
  const html = renderDashboard({
    ...report,
    dependencies: [],
    candidates: [],
  });
  assert.match(html, /No candidates\./);
  assert.match(html, /No dependency findings\./);
  assert.match(html, /No diagnostics\./);
});
