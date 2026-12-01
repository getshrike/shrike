import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  detectTestRunner,
  selectTests,
  selectedTestCheck,
} from "../src/test-impact.ts";

const snapshot = {
  files: [
    { path: "src/a.ts" },
    { path: "src/barrel.ts" },
    { path: "src/a.test.ts" },
    { path: "src/other.test.ts" },
  ],
  symbols: [
    { key: "src/a.ts#dead", file: "src/a.ts" },
    { key: "src/barrel.ts#re-export", file: "src/barrel.ts" },
    { key: "src/a.test.ts#test", file: "src/a.test.ts" },
    { key: "src/other.test.ts#test", file: "src/other.test.ts" },
  ],
  edges: [
    { source: "src/barrel.ts#re-export", target: "src/a.ts#dead" },
    { source: "src/a.test.ts#test", target: "src/barrel.ts#re-export" },
  ],
  sccs: [],
};

test("selects tests through reverse dependencies", () => {
  assert.deepEqual(selectTests(snapshot, ["src/a.ts#dead"]), ["src/a.test.ts"]);
});

test("selects tests through a strongly connected component", () => {
  const cyclic = {
    ...snapshot,
    edges: [{ source: "src/a.test.ts#test", target: "src/barrel.ts#re-export" }],
    sccs: [["src/a.ts#dead", "src/barrel.ts#re-export"]],
  };
  assert.deepEqual(selectTests(cyclic, ["src/a.ts#dead"]), ["src/a.test.ts"]);
});

test("a file subject selects tests that import the file", () => {
  assert.deepEqual(selectTests(snapshot, ["src/barrel.ts"]), ["src/a.test.ts"]);
});

test("returns an empty list instead of guessing when no test reaches the subject", () => {
  assert.deepEqual(selectTests(snapshot, ["src/missing.ts"]), []);
});

test("a test file is selected when it is itself the subject", () => {
  assert.deepEqual(selectTests(snapshot, ["src/other.test.ts#test"]), ["src/other.test.ts"]);
});

test("selection is sorted and deduplicated", () => {
  const both = {
    ...snapshot,
    edges: [
      ...snapshot.edges,
      { source: "src/other.test.ts#test", target: "src/barrel.ts#re-export" },
    ],
  };
  assert.deepEqual(selectTests(both, ["src/a.ts#dead"]), [
    "src/a.test.ts",
    "src/other.test.ts",
  ]);
});

test("detects the supported test runners", () => {
  assert.equal(detectTestRunner("vitest run"), "vitest");
  assert.equal(detectTestRunner("jest --coverage"), "jest");
  assert.equal(detectTestRunner("mocha 'test/**/*.js'"), "mocha");
  assert.equal(detectTestRunner("node --test test/"), "node-test");
  assert.equal(detectTestRunner("sh scripts/test.sh"), null);
  assert.equal(detectTestRunner(undefined), null);
});

test("builds a selected-test check only when the runner is usable", () => {
  const directory = mkdtempSync(join(tmpdir(), "shrike-test-impact-"));
  try {
    const selected = selectedTestCheck(directory, "node --test test/", ["test/a.test.mjs"]);
    assert.equal(selected.status, "ran");
    assert.equal(selected.status === "ran" ? selected.check.name : null, "test:selected");
    assert.equal(selected.status === "ran" ? selected.check.command : null, "node --test test/a.test.mjs");

    const missing = selectedTestCheck(directory, "vitest run", ["test/a.test.ts"]);
    assert.equal(missing.status, "unavailable");
    assert.match(missing.status === "unavailable" ? missing.reason : "", /vitest/);
    assert.equal(selectedTestCheck(directory, "node --test", []).status, "not-applicable");
    assert.equal(selectedTestCheck(directory, "sh test.sh", ["test/a.test.mjs"]).status, "not-applicable");
    assert.equal(selectedTestCheck(directory, undefined, ["test/a.test.mjs"]).status, "not-applicable");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
