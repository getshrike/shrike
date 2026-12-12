import test from "node:test";
import assert from "node:assert/strict";
import { measureDeletion } from "../src/deletion.ts";

const patch = (body) => `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n${body}`;

test("complete deletion counts planned lines", () => {
  const coverage = measureDeletion(patch("@@ -1,3 +1,0 @@\n-a\n-b\n-c\n"), [
    { file: "src/a.ts", startLine: 1, endLine: 3 },
  ]);
  assert.deepEqual(coverage, {
    plannedLines: 3,
    removedLines: 3,
    retainedLines: 0,
    addedLines: 0,
    outOfScopeLines: 0,
    verdict: "complete",
  });
});

test("retained planned lines under a guard fail as guard-and-go", () => {
  const coverage = measureDeletion(patch("@@ -1,3 +1,7 @@\n a\n b\n c\n+if (false) {\n+  a();\n+}\n+try { b(); } catch {}\n"), [
    { file: "src/a.ts", startLine: 1, endLine: 3 },
  ]);
  assert.equal(coverage.retainedLines, 3);
  assert.equal(coverage.verdict, "guard-and-go");
});

test("removing an unplanned line fails as out-of-scope", () => {
  const coverage = measureDeletion(patch("@@ -1,2 +1,0 @@\n-a\n-other\n"), [
    { file: "src/a.ts", startLine: 1, endLine: 1 },
  ]);
  assert.equal(coverage.outOfScopeLines, 1);
  assert.equal(coverage.verdict, "out-of-scope-deletion");
});

test("blank separator adjacent to a planned span is collateral", () => {
  const coverage = measureDeletion(
    patch("@@ -1,4 +1,1 @@\n-\n-b\n-c\n d\n"),
    [{ file: "src/a.ts", startLine: 2, endLine: 3 }],
  );
  assert.equal(coverage.outOfScopeLines, 0);
  assert.equal(coverage.verdict, "complete");
});

test("blank line away from a planned span is still out-of-scope", () => {
  const coverage = measureDeletion(
    patch("@@ -1,4 +1,3 @@\n a\n-\n c\n d\n"),
    [{ file: "src/a.ts", startLine: 4, endLine: 4 }],
  );
  assert.equal(coverage.outOfScopeLines, 1);
  assert.equal(coverage.verdict, "out-of-scope-deletion");
});

test("partial deletion below 95 percent is incomplete", () => {
  const body = `@@ -1,10 +1,1 @@\n${"-line\n".repeat(9)} kept\n`;
  const coverage = measureDeletion(patch(body), [
    { file: "src/a.ts", startLine: 1, endLine: 10 },
  ]);
  assert.equal(coverage.removedLines, 9);
  assert.equal(coverage.retainedLines, 1);
  assert.equal(coverage.verdict, "incomplete-deletion");
});

test("a mid-line span does not require its boundary lines to be deleted", () => {
  // `if (true) { live } else { dead }` removes only the alternate. The
  // consequent's closing brace and the alternate's closing brace share the
  // result, so the diff keeps one boundary line as context.
  const body = "@@ -1,3 +1,1 @@\n-  } else {\n-    return 4;\n   }\n";
  const coverage = measureDeletion(patch(body), [{
    file: "src/a.ts",
    startLine: 1,
    endLine: 3,
    partialStart: true,
    partialEnd: true,
  }]);
  assert.equal(coverage.plannedLines, 3);
  assert.equal(coverage.removedLines, 2);
  assert.equal(coverage.retainedLines, 0);
  assert.equal(coverage.verdict, "complete");
});

test("a partial span that deleted nothing is still incomplete", () => {
  const coverage = measureDeletion(patch("@@ -1,1 +1,1 @@\n kept\n"), [{
    file: "src/a.ts",
    startLine: 1,
    endLine: 1,
    partialStart: true,
    partialEnd: true,
  }]);
  assert.equal(coverage.removedLines, 0);
  assert.equal(coverage.verdict, "incomplete-deletion");
});

test("a diff header with spaces in the path still selects the new file", () => {
  const header = "diff --git a/src/a b.ts b/src/a b.ts\n--- a/src/a b.ts\n+++ b/src/a b.ts\n";
  const coverage = measureDeletion(`${header}@@ -1,1 +1,0 @@\n-x\n`, [
    { file: "src/a b.ts", startLine: 1, endLine: 1 },
  ]);
  assert.equal(coverage.removedLines, 1);
  assert.equal(coverage.outOfScopeLines, 0);
});

test("an ambiguous diff header is scanned without backtracking", { timeout: 2000 }, () => {
  const header = `diff --git a/a${" b/a".repeat(20000)} b/target.ts\n`;
  const coverage = measureDeletion(`${header}@@ -1,1 +1,0 @@\n-x\n`, [
    { file: "target.ts", startLine: 1, endLine: 1 },
  ]);
  assert.equal(coverage.removedLines, 1);
  assert.equal(coverage.outOfScopeLines, 0);
});

test("file scope accepts removals only from named files", () => {
  const patch = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,1 +1,0 @@",
    "-export const dead = 1;",
    "diff --git a/src/other.ts b/src/other.ts",
    "--- a/src/other.ts",
    "+++ b/src/other.ts",
    "@@ -1,1 +1,0 @@",
    "-export const live = 2;",
  ].join("\n");
  const coverage = measureDeletion(patch, [], new Set(["src/a.ts"]));
  assert.equal(coverage.outOfScopeLines, 1);
  assert.equal(coverage.verdict, "out-of-scope-deletion");

  const inScope = measureDeletion(patch, [], new Set(["src/a.ts", "src/other.ts"]));
  assert.equal(inScope.outOfScopeLines, 0);
  assert.equal(inScope.removedLines, 2);
  assert.equal(inScope.verdict, "complete");
});

test("file scope rejects a non-plan line outside the named files", () => {
  const patch = [
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1,1 +1,0 @@",
    "-export const unplanned = 1;",
  ].join("\n");
  const coverage = measureDeletion(patch, [], new Set(["src/a.ts"]));
  assert.equal(coverage.removedLines, 0);
  assert.equal(coverage.verdict, "out-of-scope-deletion");
});

test("import rewrite inside a planned-removal hunk is collateral", () => {
  const coverage = measureDeletion(
    patch('@@ -1,5 +1,2 @@\n-import { used, deadCfg } from "./x";\n+import { used } from "./x";\n const y = 1;\n-export function dead() {\n-  return 2;\n-}\n'),
    [{ file: "src/a.ts", startLine: 3, endLine: 5 }],
  );
  assert.equal(coverage.outOfScopeLines, 0);
  assert.equal(coverage.verdict, "complete");
});

test("import removal alone stays out-of-scope and names the line", () => {
  const coverage = measureDeletion(
    patch('@@ -1,3 +1,2 @@\n-import { dead } from "./x";\n const y = 1;\n const z = 2;\n'),
    [{ file: "src/a.ts", startLine: 3, endLine: 3 }],
  );
  assert.equal(coverage.outOfScopeLines, 1);
  assert.equal(coverage.verdict, "out-of-scope-deletion");
  assert.deepEqual(coverage.outOfScopeDetails, [
    { file: "src/a.ts", line: 1, text: 'import { dead } from "./x";' },
  ]);
});

test("blank line inside a planned-removal hunk is collateral even when not adjacent", () => {
  const coverage = measureDeletion(
    patch("@@ -1,5 +1,3 @@\n a\n-\n c\n-d\n e\n"),
    [{ file: "src/a.ts", startLine: 4, endLine: 4 }],
  );
  assert.equal(coverage.outOfScopeLines, 0);
  assert.equal(coverage.verdict, "complete");
});
