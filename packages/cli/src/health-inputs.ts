/**
 * Host-side inputs for `shrike health`.
 *
 * Coverage and churn stay outside the engine: the host normalizes coverage
 * records and counts commits, then passes only deterministic summaries.
 */
import { execFileSync } from "node:child_process";

import type { CoverageRecord, CoverageStatus } from "@shrike/coverage";
import { compareText } from "./report/format.ts";

export interface HealthCoverageInput {
  symbol: string;
  coveredBasisPoints: number;
}

export interface HealthChurnInput {
  file: string;
  commits: number;
}

const BASIS_POINTS: Record<Exclude<CoverageStatus, "unknown">, number> = {
  covered: 10_000,
  partial: 5_000,
  uncovered: 0,
};

/** Map coverage status to the integer basis points the CRAP formula needs. */
export function coverageBasisPoints(records: CoverageRecord[]): HealthCoverageInput[] {
  return records
    .filter((record): record is CoverageRecord & { status: Exclude<CoverageStatus, "unknown"> } =>
      record.status !== "unknown")
    .map((record) => ({
      symbol: record.symbol,
      coveredBasisPoints: BASIS_POINTS[record.status],
    }))
    .sort((left, right) => compareText(left.symbol, right.symbol));
}

/** Count commits touching each file in the window. Missing git history is empty. */
export function churnByFile(root: string, days: number): HealthChurnInput[] {
  try {
    const output = execFileSync(
      "git",
      ["log", `--since=${days} days ago`, "--name-only", "--pretty=format:"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const counts = new Map<string, number>();
    for (const line of output.split("\n")) {
      const file = line.trim();
      if (file.length === 0) continue;
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([file, commits]) => ({ file, commits }))
      .sort((left, right) => compareText(left.file, right.file));
  } catch {
    return [];
  }
}
