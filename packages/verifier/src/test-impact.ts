/**
 * Deterministic test impact selection.
 *
 * Given the symbols a batch removes, select the test files that import the
 * candidate file or any reverse dependency of it. Selection is a best-effort
 * narrowing, never a reason to skip verification: an empty result means the
 * caller must run the full suite.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { detectPackageManager, type PackageManager } from "./checks.ts";
import type { CheckSpec } from "./types.ts";

export interface TestImpactSnapshot {
  files: Array<{ path: string }>;
  symbols: Array<{ key: string; file: string }>;
  edges: Array<{ source: string; target: string }>;
  sccs?: string[][];
}

export function isTestPath(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    lower.includes(".test.") ||
    lower.includes(".spec.") ||
    lower.includes("__tests__/") ||
    lower.includes("/tests/") ||
    lower.includes("/test/") ||
    lower.startsWith("tests/") ||
    lower.startsWith("test/") ||
    lower.startsWith("cypress/") ||
    lower.startsWith("e2e/")
  );
}

function candidateFiles(snapshot: TestImpactSnapshot, subject: string): Set<string> {
  const files = new Set<string>();
  const symbol = snapshot.symbols.find((candidate) => candidate.key === subject);
  if (symbol) {
    files.add(symbol.file);
    for (const scc of snapshot.sccs ?? []) {
      if (!scc.includes(subject)) continue;
      for (const key of scc) {
        const member = snapshot.symbols.find((candidate) => candidate.key === key);
        if (member) files.add(member.file);
      }
    }
  } else if (snapshot.files.some((file) => file.path === subject)) {
    files.add(subject);
  }
  return files;
}

/** Select test files that can reach any of the subjects through imports. */
export function selectTests(snapshot: TestImpactSnapshot, subjects: string[]): string[] {
  const targets = new Set<string>();
  for (const subject of subjects) {
    for (const file of candidateFiles(snapshot, subject)) targets.add(file);
  }
  if (targets.size === 0) return [];

  const fileBySymbol = new Map<string, string>();
  for (const symbol of snapshot.symbols) fileBySymbol.set(symbol.key, symbol.file);
  const importers = new Map<string, Set<string>>();
  for (const edge of snapshot.edges) {
    const source = fileBySymbol.get(edge.source);
    const target = fileBySymbol.get(edge.target);
    if (source === undefined || target === undefined || source === target) continue;
    const parents = importers.get(target) ?? new Set<string>();
    parents.add(source);
    importers.set(target, parents);
  }

  const seen = new Set(targets);
  const queue = [...targets];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    for (const parent of importers.get(file) ?? []) {
      if (seen.has(parent)) continue;
      seen.add(parent);
      queue.push(parent);
    }
  }
  return [...seen].filter(isTestPath).sort();
}

export type TestRunner = "vitest" | "jest" | "mocha" | "node-test";

/** Detect a test runner from the project's `test` script body. */
export function detectTestRunner(script: string | undefined): TestRunner | null {
  if (!script) return null;
  if (/\bvitest\b/.test(script)) return "vitest";
  if (/\bjest\b/.test(script)) return "jest";
  if (/\bmocha\b/.test(script)) return "mocha";
  if (/\bnode\s+--test\b/.test(script)) return "node-test";
  return null;
}

function execPrefix(manager: PackageManager): string {
  switch (manager) {
    case "npm":
      return "npx";
    case "yarn":
      return "yarn";
    case "bun":
      return "bunx";
    default:
      return "pnpm exec";
  }
}

function quote(path: string): string {
  return /^[A-Za-z0-9_./@-]+$/.test(path) ? path : `"${path.replaceAll('"', '\\"')}"`;
}

export type SelectedTestCheck =
  | { status: "ran"; check: CheckSpec }
  | { status: "not-applicable"; reason: string }
  | { status: "unavailable"; reason: string };

/**
 * Build the selected-test check. It runs before the full suite so a failing
 * selected test rejects the batch without paying for the whole suite.
 *
 * `unavailable` and `not-applicable` describe only the optimization. The full
 * suite still runs; neither result is allowed to stand in for verification.
 */
export function selectedTestCheck(
  root: string,
  testScript: string | undefined,
  tests: string[],
): SelectedTestCheck {
  if (tests.length === 0) {
    return { status: "not-applicable", reason: "no test file reaches the deleted symbols" };
  }
  const runner = detectTestRunner(testScript);
  if (runner === null) {
    return {
      status: "not-applicable",
      reason: testScript === undefined
        ? "the project declares no test script"
        : "the test script does not use a supported runner",
    };
  }
  const manager = detectPackageManager(root);
  const quoted = tests.map(quote).join(" ");
  if (runner === "node-test") {
    return {
      status: "ran",
      check: {
        name: "test:selected",
        command: `node --test ${quoted}`,
        timeoutMs: 300_000,
        required: true,
        reruns: 0,
      },
    };
  }
  const binary = join(root, "node_modules", ".bin", runner);
  if (!existsSync(binary)) {
    return {
      status: "unavailable",
      reason: `${runner} is not installed at node_modules/.bin`,
    };
  }
  const args = runner === "vitest" ? `run ${quoted}` : quoted;
  return {
    status: "ran",
    check: {
      name: "test:selected",
      command: `${execPrefix(manager)} ${runner} ${args}`,
      timeoutMs: 300_000,
      required: true,
      reruns: 0,
    },
  };
}
