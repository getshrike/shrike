import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FAMILIES,
  STATUSES,
  auditCoverage,
  auditEvidence,
  auditInvariants,
  evidencePaths,
  evidenceTokens,
  loadWorkspaceMembers,
  parseCoverageExclusions,
} from "../check-invariants.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function table(rows) {
  return [
    "| ID | Invariant | Enforced at | Status | Evidence |",
    "| --- | --- | --- | --- | --- |",
    ...rows.map(
      ([id, status = "proved", evidence = "bounded proof: `case`"]) =>
        `| ${id} | statement | site | ${status} | ${evidence} |`,
    ),
  ].join("\n");
}

test("a classified catalog with contiguous families passes", () => {
  const doc = [
    table([
      ["S1", "proved", "bounded proof: `oracle`"],
      ["D1", "counterexample-backed", "regression: `case`"],
      ["D2", "out of scope", "enforced: structural"],
      ["R1", "proved", "corpus harness"],
    ]),
    "",
    "## Known gaps",
    "",
    "- `D2` is structural and has no input model.",
  ].join("\n");
  const { rows, problems } = auditInvariants(doc);
  assert.equal(rows.length, 4);
  assert.deepEqual(problems, []);
  assert.deepEqual([...STATUSES], ["proved", "counterexample-backed", "out of scope"]);
});

test("an unknown status is rejected", () => {
  const { problems } = auditInvariants(table([["S1", "vibes", "bounded proof: `x`"]]));
  assert.ok(problems.some((problem) => problem.includes("status must be one of")));
});

test("a proved row without a property or bounded proof is rejected", () => {
  const { problems } = auditInvariants(
    table([["S1", "proved", "reviewed carefully"]]),
  );
  assert.ok(problems.some((problem) => problem.includes("no property, bounded proof")));
});

test("an out-of-scope row must be named in Known gaps", () => {
  const { problems } = auditInvariants(
    [table([["S1", "out of scope", "enforced: structural"]]), "", "## Known gaps", "- nothing"].join("\n"),
  );
  assert.ok(problems.some((problem) => problem.includes("must be named in Known gaps")));
});

test("duplicate ids and family gaps are rejected", () => {
  const { problems } = auditInvariants(
    table([
      ["S1", "proved", "bounded proof: `a`"],
      ["S1", "proved", "bounded proof: `b`"],
      ["S3", "proved", "bounded proof: `c`"],
    ]),
  );
  assert.ok(problems.some((problem) => problem.includes("duplicate id")));
  assert.ok(problems.some((problem) => problem.includes("must number contiguously")));
});

test("every known family is audited", () => {
  assert.deepEqual(FAMILIES, ["S", "D", "R", "F", "Δ", "E", "P", "A", "M", "O", "H"]);
  const doc = FAMILIES.map((family) =>
    `| ${family}1 | statement | site | proved | property: \`case\` |`,
  ).join("\n");
  const { rows, problems } = auditInvariants(doc);
  assert.equal(rows.length, FAMILIES.length);
  assert.deepEqual(problems, []);
});

test("the checked-in catalog classifies every row", () => {
  const doc = readFileSync(join(root, "docs", "invariants.md"), "utf8");
  const { rows, problems } = auditInvariants(doc);
  assert.ok(rows.length >= 64);
  assert.deepEqual(problems, []);
  for (const row of rows) {
    assert.ok(STATUSES.has(row.cells[3]), `${row.id}: ${row.cells[3]}`);
  }
  assert.deepEqual(auditEvidence(doc, root), []);
});

function coverageDoc(exclusions = "") {
  return [
    "| S1 | statement | `crates/a/src` | proved | bounded proof: `case` |",
    "",
    "## Coverage exclusions",
    "",
    "| Member | Reason |",
    "| --- | --- |",
    exclusions,
  ].join("\n");
}

test("a referenced member and a reasoned exclusion are covered", () => {
  const doc = coverageDoc(
    "| `crates/b`, `packages/c/*` | adapter and packaging |",
  );
  assert.deepEqual(
    auditCoverage(doc, ["crates/a", "crates/b", "packages/c/one"]),
    [],
  );
  assert.deepEqual(parseCoverageExclusions(doc).map((row) => row.reason), [
    "adapter and packaging",
  ]);
});

test("an unreferenced member without an exclusion fails", () => {
  const problems = auditCoverage(coverageDoc(), ["crates/a", "crates/b"]);
  assert.ok(problems.some((problem) => problem.includes("crates/b: no invariant")));
});

test("an exclusion without a reason fails", () => {
  const problems = auditCoverage(coverageDoc("| `crates/b` |  |"), ["crates/a", "crates/b"]);
  assert.ok(problems.some((problem) => problem.includes("empty reason")));
});

test("a stale exclusion and a contradictory exclusion fail", () => {
  const stale = auditCoverage(coverageDoc("| `crates/missing` | gone |"), ["crates/a"]);
  assert.ok(stale.some((problem) => problem.includes("matches no workspace member")));

  const contradictory = auditCoverage(
    coverageDoc("| `crates/a` | duplicated |"),
    ["crates/a"],
  );
  assert.ok(
    contradictory.some((problem) => problem.includes("named by an invariant and also excluded")),
  );
});

test("every checked-in workspace member is covered or excluded", () => {
  const doc = readFileSync(join(root, "docs", "invariants.md"), "utf8");
  const members = loadWorkspaceMembers(root);
  assert.ok(members.includes("crates/shrike-engine"));
  assert.ok(members.includes("packages/platform/linux-x64"));
  assert.deepEqual(auditCoverage(doc, members), []);
});

test("evidence tokens are unique non-path citations", () => {
  const doc = table([[
    "S1",
    "proved",
    "property: `some_property_name`, `case`, `notSnake`, `two_words`, `crates/a/src/lib.rs::f`, `a/b`",
  ]]);
  assert.deepEqual(evidenceTokens(doc), ["case", "notSnake", "some_property_name", "two_words"]);
  assert.deepEqual(evidencePaths(doc), ["crates/a/src/lib.rs"]);
});

test("every evidence token must exist in non-doc source", (t) => {
  const root = mkdtempSync(join(tmpdir(), "shrike-invariants-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "crates/a/src"), { recursive: true });
  writeFileSync(join(root, "crates/a/src/lib.rs"), "fn existing_property() {}\n");
  const present = table([["S1", "proved", "property: `existing_property`"]]);
  assert.deepEqual(auditEvidence(present, root), []);

  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs/invariants.md"), "`missing_property`\n");
  const missing = table([["S1", "proved", "property: `missing_property`"]]);
  assert.deepEqual(auditEvidence(missing, root), [
    "evidence token `missing_property` is not present in non-doc source",
  ]);

  const moved = table([["S1", "proved", "property: `crates/missing/src/lib.rs::gone`"]]);
  assert.deepEqual(auditEvidence(moved, root), [
    "evidence path `crates/missing/src/lib.rs` does not exist",
  ]);
});
