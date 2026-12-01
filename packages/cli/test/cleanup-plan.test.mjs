import test from "node:test";
import assert from "node:assert/strict";

import { buildCleanupPlan, candidateFile, renderCleanupPlan } from "../src/cleanup-plan.ts";
import { gateCleanupInputs } from "../src/cleanup.ts";

function candidate(overrides) {
  return {
    id: `id-${overrides.subject}`,
    kind: "unused-export",
    subject: "src/a.ts#dead",
    confidence: "proven",
    evidence: [],
    gaps: [],
    action: "delete-symbol",
    impact: {
      lines: 1,
      bytes: 0,
      symbols: 1,
      files: 1,
      dependencies: 0,
      contextTokens: 12,
      routes: 0,
    },
    risk: {
      publicApi: false,
      runtimeHot: false,
      testCoverage: "unknown",
      dynamic: false,
    },
    verification: {
      checks: ["typecheck"],
      tests: [],
      removalAssertion: false,
      requireEvidence: ["reachability"],
      bisect: true,
    },
    ...overrides,
  };
}

function projection(candidates) {
  return {
    schemaVersion: "1.0",
    graphHash: "blake3:11",
    candidates,
    summary: {
      candidates: candidates.length,
      actionable: candidates.filter((item) => item.confidence !== "blocked").length,
      blocked: candidates.filter((item) => item.confidence === "blocked").length,
      lines: candidates.reduce((total, item) => total + item.impact.lines, 0),
      contextTokens: 0,
      byKind: {},
      byConfidence: {},
      byAction: {},
    },
    evidenceSummary: [],
    diagnostics: [],
  };
}

test("extracts the file from every subject shape", () => {
  assert.equal(candidateFile("src/a.ts#dead"), "src/a.ts");
  assert.equal(candidateFile("package.json#left-pad@1.0.0"), "package.json");
  assert.equal(candidateFile("src/dead.ts"), "src/dead.ts");
  assert.equal(candidateFile("family-abc123"), null);
});

test("batches by action, kind, and confidence", () => {
  const plan = buildCleanupPlan(projection([
    candidate({ subject: "src/a.ts#one" }),
    candidate({ subject: "src/b.ts#two" }),
    candidate({ subject: "src/c.ts#three", action: "remove-member", kind: "unused-member" }),
  ]));
  assert.equal(plan.totals.actionable, 3);
  assert.equal(plan.totals.batches, 2);
  assert.deepEqual(
    plan.batches.map((batch) => batch.action).sort(),
    ["delete-symbol", "remove-member"],
  );
  const symbols = plan.batches.find((batch) => batch.action === "delete-symbol");
  assert.deepEqual(symbols.subjects, ["src/a.ts#one", "src/b.ts#two"]);
  for (const batch of plan.batches) assert.match(batch.id, /^batch_[0-9a-f]{16}$/);
});

test("same-action candidates share a batch even in the same file", () => {
  const plan = buildCleanupPlan(projection([
    candidate({ subject: "src/a.ts#one" }),
    candidate({ subject: "src/a.ts#two" }),
    candidate({ subject: "src/b.ts#three" }),
  ]));
  assert.equal(plan.totals.batches, 1);
  assert.deepEqual(plan.batches[0].subjects, [
    "src/a.ts#one",
    "src/a.ts#two",
    "src/b.ts#three",
  ]);
  assert.deepEqual(plan.conflicts, []);
});

test("reports shared files across different actions", () => {
  const plan = buildCleanupPlan(projection([
    candidate({ subject: "src/a.ts#one" }),
    candidate({
      subject: "src/a.ts#two",
      action: "remove-member",
      kind: "unused-member",
    }),
  ]));
  assert.equal(plan.conflicts[0].reason, "shared-file-actions");
});

test("blocked candidates never enter a batch", () => {
  const plan = buildCleanupPlan(projection([
    candidate({ subject: "src/a.ts#one" }),
    candidate({
      subject: "src/a.ts#two",
      confidence: "blocked",
      gaps: [{ kind: "dynamic-import", reason: "computed", remediation: "make static" }],
    }),
  ]));
  assert.equal(plan.totals.blocked, 1);
  assert.equal(plan.batches.length, 1);
  assert.deepEqual(plan.blocked, [{
    id: "id-src/a.ts#two",
    subject: "src/a.ts#two",
    reasons: ["dynamic-import"],
  }]);
});

test("a cleanup gate removes blocked and suppressed subjects from the plan input", () => {
  const snapshot = {
    candidates: ["src/a.ts#keep", "src/b.ts#blocked"],
    unusedFiles: ["src/c.ts", "src/d.ts"],
  };
  const result = gateCleanupInputs(snapshot, projection([
    candidate({ subject: "src/a.ts#keep" }),
    candidate({ subject: "src/b.ts#blocked", confidence: "blocked" }),
    candidate({ subject: "src/d.ts", kind: "unused-file", action: "delete-file" }),
  ]));
  assert.deepEqual(snapshot.candidates, ["src/a.ts#keep"]);
  assert.deepEqual(snapshot.unusedFiles, ["src/d.ts"]);
  assert.deepEqual(result.blocked, ["src/b.ts#blocked"]);
  assert.deepEqual(result.hidden, ["src/b.ts#blocked", "src/c.ts"]);
});

test("the plan id and ordering are deterministic", () => {
  const candidates = [
    candidate({ subject: "src/b.ts#two" }),
    candidate({ subject: "src/a.ts#one" }),
  ];
  const first = buildCleanupPlan(projection(candidates));
  const second = buildCleanupPlan(projection([...candidates].reverse()));
  assert.deepEqual(first, second);
  assert.match(first.id, /^cplan_[0-9a-f]{16}$/);
  assert.match(renderCleanupPlan(first), /Cleanup plan cplan_/);
});
