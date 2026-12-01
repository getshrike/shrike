/** Score an analysis snapshot against the generator's planted ground truth. */

/**
 * Compare `snapshot.candidates`/`unusedFiles` with the symbols and files the
 * generator planted as dead. `traps` are live symbols that must never be
 * reported. Returns counts, precision/recall, and five failing samples.
 */
export function scoreTruth(snapshot, truth) {
  if (!truth) return null;
  const candidates = new Set(snapshot.candidates);
  const expected = new Set(truth.unusedSymbols ?? []);
  const missing = [...expected].filter((key) => !candidates.has(key));
  const unexpected = [...candidates].filter((key) => !expected.has(key));
  const trapsReported = (truth.traps ?? []).filter((key) => candidates.has(key));
  const unusedFiles = new Set(snapshot.unusedFiles ?? []);
  const missingFiles = (truth.unreachableFiles ?? []).filter((file) => !unusedFiles.has(file));
  const symbols = new Set((snapshot.symbols ?? []).map((symbol) => symbol.key));
  const requiredLive = [...new Set([...(truth.liveSymbols ?? []), ...(truth.traps ?? [])])];
  const missingLive = requiredLive.filter((key) => !symbols.has(key));
  const recall = expected.size === 0 ? 1 : (expected.size - missing.length) / expected.size;
  const precision = candidates.size === 0 ? 1 : (candidates.size - unexpected.length) / candidates.size;
  return {
    expected: expected.size,
    candidates: candidates.size,
    missing: missing.length,
    unexpected: unexpected.length,
    trapsReported: trapsReported.length,
    missingFiles: missingFiles.length,
    missingLive: missingLive.length,
    recall,
    precision,
    samples: {
      missing: missing.slice(0, 5),
      unexpected: unexpected.slice(0, 5),
      trapsReported: trapsReported.slice(0, 5),
      missingFiles: missingFiles.slice(0, 5),
      missingLive: missingLive.slice(0, 5),
    },
  };
}

export function truthFailed(report) {
  return report !== null && (
    report.missing > 0 ||
    report.unexpected > 0 ||
    report.trapsReported > 0 ||
    report.missingFiles > 0 ||
    report.missingLive > 0
  );
}
