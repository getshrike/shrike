import type { Receipt, ReceiptOutcome } from "./types.ts";

/**
 * Deterministic cleanup throughput derived from existing receipts.
 *
 * Cleanup velocity is measured per verified batch, not per wall-clock second,
 * so the same receipt directory always produces the same summary. A batch is
 * counted when verification kept it (`verified` or `flaky`); rejected and
 * failed batches deleted nothing.
 */
export interface ReceiptSummary {
  schemaVersion: "1.0";
  receipts: number;
  verified: number;
  flaky: number;
  rejected: number;
  other: number;
  linesRemoved: number;
  symbolsRemoved: number;
  filesRemoved: number;
  cleanupVelocity: {
    verifiedBatches: number;
    linesPerVerifiedBatch: number;
    symbolsPerVerifiedBatch: number;
    filesPerVerifiedBatch: number;
  };
  byOutcome: Array<{ outcome: ReceiptOutcome; count: number }>;
}

const KEPT_OUTCOMES = new Set<ReceiptOutcome>(["verified", "flaky"]);

function perBatch(total: number, batches: number): number {
  if (batches === 0) return 0;
  return Math.round((total / batches) * 100) / 100;
}

/** Aggregate receipts into the cleanup-velocity summary. */
export function summarizeReceipts(receipts: readonly Receipt[]): ReceiptSummary {
  const counts = new Map<ReceiptOutcome, number>();
  let verified = 0;
  let flaky = 0;
  let rejected = 0;
  let linesRemoved = 0;
  let symbolsRemoved = 0;
  let filesRemoved = 0;

  for (const receipt of receipts) {
    counts.set(receipt.outcome, (counts.get(receipt.outcome) ?? 0) + 1);
    if (receipt.outcome === "verified") verified += 1;
    else if (receipt.outcome === "flaky") flaky += 1;
    else if (receipt.outcome === "rejected") rejected += 1;
    if (!KEPT_OUTCOMES.has(receipt.outcome)) continue;
    linesRemoved += receipt.batch.linesRemoved;
    symbolsRemoved += receipt.batch.symbols.length;
    filesRemoved += receipt.batch.files.length;
  }

  const verifiedBatches = verified + flaky;
  return {
    schemaVersion: "1.0",
    receipts: receipts.length,
    verified,
    flaky,
    rejected,
    other: receipts.length - verified - flaky - rejected,
    linesRemoved,
    symbolsRemoved,
    filesRemoved,
    cleanupVelocity: {
      verifiedBatches,
      linesPerVerifiedBatch: perBatch(linesRemoved, verifiedBatches),
      symbolsPerVerifiedBatch: perBatch(symbolsRemoved, verifiedBatches),
      filesPerVerifiedBatch: perBatch(filesRemoved, verifiedBatches),
    },
    byOutcome: [...counts.entries()]
      .map(([outcome, count]) => ({ outcome, count }))
      .sort((left, right) => left.outcome < right.outcome ? -1 : left.outcome > right.outcome ? 1 : 0),
  };
}
