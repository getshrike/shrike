import test from "node:test";
import assert from "node:assert/strict";
import { summarizeReceipts } from "../src/summary.ts";

function receipt(outcome, linesRemoved, symbols, files) {
  return {
    outcome,
    batch: { id: `batch-${outcome}`, linesRemoved, symbols, files },
  };
}

test("summarizeReceipts reports zero velocity for an empty receipt directory", () => {
  const summary = summarizeReceipts([]);
  assert.equal(summary.receipts, 0);
  assert.equal(summary.cleanupVelocity.verifiedBatches, 0);
  assert.equal(summary.cleanupVelocity.linesPerVerifiedBatch, 0);
  assert.deepEqual(summary.byOutcome, []);
});

test("summarizeReceipts counts only kept batches in cleanup velocity", () => {
  const summary = summarizeReceipts([
    receipt("verified", 10, ["src/a.ts#a", "src/b.ts#b"], ["src/a.ts"]),
    receipt("flaky", 5, ["src/c.ts#c"], ["src/c.ts"]),
    receipt("rejected", 100, ["src/dead.ts#dead"], ["src/dead.ts"]),
    receipt("error", 0, [], []),
  ]);

  assert.equal(summary.receipts, 4);
  assert.equal(summary.verified, 1);
  assert.equal(summary.flaky, 1);
  assert.equal(summary.rejected, 1);
  assert.equal(summary.other, 1);
  assert.equal(summary.linesRemoved, 15);
  assert.equal(summary.symbolsRemoved, 3);
  assert.equal(summary.filesRemoved, 2);
  assert.deepEqual(summary.cleanupVelocity, {
    verifiedBatches: 2,
    linesPerVerifiedBatch: 7.5,
    symbolsPerVerifiedBatch: 1.5,
    filesPerVerifiedBatch: 1,
  });
  assert.deepEqual(summary.byOutcome, [
    { outcome: "error", count: 1 },
    { outcome: "flaky", count: 1 },
    { outcome: "rejected", count: 1 },
    { outcome: "verified", count: 1 },
  ]);
});

test("summarizeReceipts is deterministic for the same receipts in any order", () => {
  const receipts = [
    receipt("verified", 10, ["src/a.ts#a"], ["src/a.ts"]),
    receipt("rejected", 3, ["src/b.ts#b"], ["src/b.ts"]),
  ];
  assert.deepEqual(
    summarizeReceipts(receipts),
    summarizeReceipts([...receipts].reverse()),
  );
});
