import test from "node:test";
import assert from "node:assert/strict";

import {
  cloneUnit, inScope, mean, median, parseUnit, parseUnifiedDiff, scoreApplied, scoreFindings,
} from "../lib/metrics.mjs";

test("parseUnit keeps path colons and splits symbols at the last hash", () => {
  assert.deepEqual(parseUnit("file:src/a.ts"), { kind: "file", file: "src/a.ts", unit: "file:src/a.ts" });
  assert.deepEqual(parseUnit("symbol:src/a.ts#name"), {
    kind: "symbol", file: "src/a.ts", name: "name", unit: "symbol:src/a.ts#name",
  });
  assert.deepEqual(parseUnit("dependency:@scope/pkg"), {
    kind: "dependency", name: "@scope/pkg", unit: "dependency:@scope/pkg",
  });
  assert.equal(parseUnit("symbol:src/a.ts#name#part").name, "part");
});

test("parseUnit rejects unknown kinds and empty values", () => {
  assert.throws(() => parseUnit("bogus:src/a.ts"), /unknown unit kind/);
  assert.throws(() => parseUnit("file:"), /empty unit value/);
  assert.throws(() => parseUnit("src/a.ts"), /invalid unit/);
});

test("cloneUnit sorts files and swaps spans with them", () => {
  assert.equal(
    cloneUnit("src/b.ts", 8, 10, "src/a.ts", 2, 4),
    "clone:src/a.ts:2-4:src/b.ts:8-10",
  );
  assert.equal(
    cloneUnit("src/a.ts", 2, 4, "src/b.ts", 8, 10),
    "clone:src/a.ts:2-4:src/b.ts:8-10",
  );
});

test("inScope matches nested globs but not sibling directories", () => {
  assert.equal(inScope("src/a/b.ts", ["src/**"]), true);
  assert.equal(inScope("src/a.ts", ["src/*.ts"]), true);
  assert.equal(inScope("src/a/b.ts", ["src/*.ts"]), false);
  assert.equal(inScope("docs/a.ts", ["src/**"]), false);
  assert.equal(inScope("anything", []), true);
});

test("scoreFindings covers expected units, counts protected hits, and ignores scope", () => {
  const task = {
    scope: ["src/**", "package.json"],
    expected: [
      { unit: "file:src/dead.ts" },
      { unit: "symbol:src/math.ts#subtract" },
      { unit: "dependency:left-pad" },
    ],
    protect: [
      { unit: "file:src/index.ts" },
      { unit: "symbol:src/math.ts#add" },
    ],
  };
  const findings = [
    { kind: "file", file: "src/dead.ts" },
    { kind: "symbol", file: "src/dead.ts", name: "inner" },
    { kind: "symbol", file: "src/math.ts", name: "subtract" },
    { kind: "dependency", name: "left-pad" },
    { kind: "file", file: "src/index.ts" },
    { kind: "symbol", file: "src/math.ts", name: "add" },
    { kind: "file", file: "src/other.ts" },
    { kind: "file", file: "docs/ignored.ts" },
  ];
  const score = scoreFindings(task, findings);
  assert.equal(score.expected, 3);
  assert.equal(score.covered, 3);
  assert.equal(score.deletionCoverage, 1);
  assert.equal(score.protectedHit, 2);
  assert.equal(score.falsePositiveRate, 1);
  assert.equal(score.unexpected, 1);
  assert.equal(score.findings, 7);
  assert.deepEqual(score.missing, []);
  assert.deepEqual(score.protectedUnits, ["file:src/index.ts", "symbol:src/math.ts#add"]);
});

test("scoreFindings reports missing units", () => {
  const task = { expected: [{ unit: "file:src/dead.ts" }], protect: [] };
  const score = scoreFindings(task, [{ kind: "file", file: "src/live.ts" }]);
  assert.equal(score.deletionCoverage, 0);
  assert.deepEqual(score.missing, ["file:src/dead.ts"]);
  assert.equal(score.unexpected, 1);
});

test("parseUnifiedDiff records removed lines, text, and deleted files", () => {
  const patch = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,3 +1,1 @@",
    "-export const a = 1;",
    "-export const b = 2;",
    "+export const a = 1;",
    "diff --git a/src/dead.ts b/src/dead.ts",
    "deleted file mode 100644",
    "--- a/src/dead.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-x",
    "-y",
    "",
  ].join("\n");
  const { removed, deleted } = parseUnifiedDiff(patch);
  assert.deepEqual([...removed.get("src/a.ts").keys()], [1, 2]);
  assert.equal(removed.get("src/a.ts").get(1), "export const a = 1;");
  assert.equal(deleted.has("src/dead.ts"), true);
  assert.deepEqual([...removed.get("src/dead.ts").keys()], [1, 2]);
  assert.equal(deleted.has("src/a.ts"), false);
});

test("scoreApplied scores files, symbols, dependencies, and clones", () => {
  const task = {
    expected: [
      { unit: "file:src/dead.ts" },
      { unit: "symbol:src/math.ts#subtract", span: [5, 7] },
      { unit: "dependency:left-pad" },
      { unit: "clone:src/a.ts:1-3:src/b.ts:1-3" },
    ],
    protect: [
      { unit: "file:src/index.ts" },
      { unit: "symbol:src/math.ts#add", span: [1, 3] },
    ],
  };
  const patch = [
    "diff --git a/package.json b/package.json",
    "--- a/package.json",
    "+++ b/package.json",
    "@@ -10,1 +10,0 @@",
    '-    "left-pad": "1.3.0",',
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,3 +1,0 @@",
    "-one",
    "-two",
    "-three",
    "diff --git a/src/dead.ts b/src/dead.ts",
    "deleted file mode 100644",
    "--- a/src/dead.ts",
    "+++ /dev/null",
    "@@ -1,1 +0,0 @@",
    "-dead",
    "diff --git a/src/math.ts b/src/math.ts",
    "--- a/src/math.ts",
    "+++ b/src/math.ts",
    "@@ -5,3 +4,0 @@",
    "-export function subtract(a: number, b: number) {",
    "-  return a - b;",
    "-}",
    "",
  ].join("\n");
  const score = scoreApplied(task, parseUnifiedDiff(patch));
  assert.equal(score.expected, 4);
  assert.equal(score.removedUnits, 4);
  assert.equal(score.deletionCoverage, 1);
  assert.equal(score.protectedRemoved, 0);
  assert.deepEqual(score.missing, []);
});

test("scoreApplied does not credit an unrelated dependency or a modified file", () => {
  const task = {
    expected: [
      { unit: "file:src/kept.ts" },
      { unit: "dependency:left-pad" },
    ],
    protect: [],
  };
  const patch = [
    "diff --git a/package.json b/package.json",
    "--- a/package.json",
    "+++ b/package.json",
    "@@ -3,1 +3,0 @@",
    '-    "typescript": "^5.9.3",',
    "diff --git a/src/kept.ts b/src/kept.ts",
    "--- a/src/kept.ts",
    "+++ b/src/kept.ts",
    "@@ -1,1 +1,1 @@",
    "-export const a = 1;",
    "+export const a = 2;",
    "",
  ].join("\n");
  const score = scoreApplied(task, parseUnifiedDiff(patch));
  assert.equal(score.removedUnits, 0);
  assert.equal(score.deletionCoverage, 0);
});

test("scoreApplied flags a protected symbol touched by a deletion", () => {
  const task = {
    expected: [],
    protect: [
      { unit: "file:src/index.ts" },
      { unit: "symbol:src/math.ts#add", span: [1, 3] },
    ],
  };
  const patch = [
    "diff --git a/src/math.ts b/src/math.ts",
    "--- a/src/math.ts",
    "+++ b/src/math.ts",
    "@@ -2,1 +2,0 @@",
    "-  return left + right;",
    "",
  ].join("\n");
  const score = scoreApplied(task, parseUnifiedDiff(patch));
  assert.equal(score.protectedRemoved, 1);
  assert.equal(score.protectedRemovalRate, 0.5);
  assert.deepEqual(score.protectedUnits, ["symbol:src/math.ts#add"]);
});

test("median and mean ignore no values", () => {
  assert.equal(median([]), null);
  assert.equal(mean([]), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(mean([1, 2, 3]), 2);
});
