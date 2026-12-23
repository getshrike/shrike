import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  EVIDENCE_CLASSES,
  auditRows,
  missingFixes,
  parseRows,
} from "../check-regressions.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function row(fixes, evidence, classes) {
  return `| ${fixes.map((fix) => `\`${fix}\``).join(", ")} | behavior | ${evidence} | ${classes} |`;
}

test("matrix rows expose their fix tokens, evidence, and classes", () => {
  const rows = parseRows(
    [
      "| Fix | Behavior | Evidence | Class |",
      "| --- | --- | --- | --- |",
      row(["abc1234", "def5678"], "`a_property`", "bounded proof"),
      row(["fedcba9"], "`a_test`", "property + integration"),
    ].join("\n"),
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].fixes, ["abc1234", "def5678"]);
  assert.deepEqual(rows[0].classes, ["bounded proof"]);
  assert.deepEqual(rows[1].classes, ["property", "integration"]);
  assert.deepEqual(auditRows(rows), []);
});

test("n/a is rejected instead of silently accepting a manual row", () => {
  const rows = parseRows(
    [
      row(["abc1234"], "visual check (no automated assertion)", "n/a"),
    ].join("\n"),
  );
  const problems = auditRows(rows);
  assert.ok(problems.some((problem) => problem.includes("n/a is not accepted")));
  assert.ok(problems.some((problem) => problem.includes("evidence is manual")));
});

test("an unknown class and empty evidence are rejected", () => {
  const rows = parseRows(
    [
      row(["abc1234"], "   ", "vibes"),
      "| `def5678` | behavior | evidence |",
    ].join("\n"),
  );
  const problems = auditRows(rows);
  assert.ok(problems.some((problem) => problem.includes("unknown evidence class")));
  assert.ok(problems.some((problem) => problem.includes("empty evidence")));
  assert.ok(problems.some((problem) => problem.includes("expected 4 cells")));
});

test("a fix commit missing from every matrix row is reported", () => {
  const rows = parseRows(row(["abc1234"], "`a_test`", "regression"));
  const missing = missingFixes(
    [
      { hash: "abc1234ffff", subject: "fix: covered" },
      { hash: "def5678ffff", subject: "fix: uncovered" },
    ],
    rows,
  );
  assert.deepEqual(missing.map((commit) => commit.hash), ["def5678ffff"]);
});

test("a row may name a fix by its exact subject, with or without the PR suffix", () => {
  const rows = parseRows(row(["fix(graph): keep template bindings live"], "`a_test`", "regression"));
  assert.deepEqual(rows[0].subjects, ["fix(graph): keep template bindings live"]);
  assert.deepEqual(auditRows(rows), []);
  const missing = missingFixes(
    [
      { hash: "a".repeat(40), subject: "fix(graph): keep template bindings live" },
      { hash: "b".repeat(40), subject: "fix(graph): keep template bindings live (#201)" },
      { hash: "c".repeat(40), subject: "fix(graph): keep template bindings" },
      { hash: "d".repeat(40), subject: "fix: keep template bindings live" },
    ],
    rows,
  );
  assert.deepEqual(missing.map((commit) => commit.hash[0]), ["c", "d"]);
});

test("the checked-in regression matrix has no n/a row", () => {
  const rows = parseRows(readFileSync(join(root, "docs", "bug-regressions.md"), "utf8"));
  assert.ok(rows.length > 50);
  for (const row of rows) {
    for (const name of row.classes) {
      assert.ok(EVIDENCE_CLASSES.has(name), `line ${row.line}: ${name}`);
    }
  }
});
