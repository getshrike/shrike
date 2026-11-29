import test from "node:test";
import assert from "node:assert/strict";

import { renderViz } from "../src/commands/viz.ts";

const data = {
  schemaVersion: "1.0",
  report: {
    schemaVersion: "1.1",
    mode: "current",
    summary: {
      analyzedFiles: 2,
      removableLines: 4,
      removableSymbols: 1,
      removableFiles: 1,
      deadWeightBasisPoints: 250,
    },
    candidates: [{
      id: "cand:0123456789abcdef",
      kind: "unused-export",
      subject: "src/a.ts#dead</script><script>alert(1)</script>",
      confidence: "proven",
      action: "delete-symbol",
      impact: { lines: 4 },
      risk: { testCoverage: "unknown" },
    }],
  },
  duplication: {
    summary: { groups: 0, instances: 0, duplicatedLines: 0, duplicatedBasisPoints: 0 },
    cloneGroups: [],
  },
  health: {
    summary: { functions: 0, files: 0, averageCyclomatic: 0, maxCyclomatic: 0 },
    functions: [],
  },
  architecture: {
    summary: { cycles: 0, violations: 0 },
    cycles: [],
    violations: [],
  },
};

test("viz renders deterministic, self-contained HTML", () => {
  const first = renderViz(data);
  const second = renderViz(data);
  assert.equal(first, second);
  assert.match(first, /^<!doctype html>/);
  assert.match(first, /application\/json/);
  assert.match(first, /Shrike cleanup report/);
  assert.ok(!first.includes("</script><script>alert(1)</script>"), "candidate text escaped the JSON block");
  assert.ok(first.includes("\\u003c/script\\u003e"), "expected escaped script terminator");
});

test("viz renders empty lenses without a broken page", () => {
  const html = renderViz({
    ...data,
    report: { ...data.report, candidates: [] },
  });
  assert.match(html, /No matching candidates/);
  assert.match(html, /No clone groups/);
  assert.match(html, /No functions analyzed/);
  assert.match(html, /No cycles/);
});
