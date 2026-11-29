import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { analyzeCoverage } from "../src/index.ts";

const snapshot = {
  files: [{ path: "src/a.ts" }, { path: "src/b.ts" }],
  symbols: [
    { key: "src/a.ts#covered", file: "src/a.ts", span: { start: 0, end: 40, line: 1, column: 1 }, lines: 4 },
    { key: "src/a.ts#uncovered", file: "src/a.ts", span: { start: 41, end: 80, line: 6, column: 1 }, lines: 4 },
    { key: "src/b.ts#unknown", file: "src/b.ts", span: { start: 0, end: 40, line: 1, column: 1 }, lines: 4 },
  ],
};

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-coverage-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "src", "b.ts"), "export const b = 2;\n");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("Istanbul statements map to covered, uncovered, and unknown symbols", (t) => {
  const root = workspace(t);
  const path = join(root, "coverage-final.json");
  writeFileSync(path, JSON.stringify({
    [join(root, "src", "a.ts")]: {
      path: join(root, "src", "a.ts"),
      statementMap: {
        "0": { start: { line: 1, column: 0 }, end: { line: 2, column: 0 } },
        "1": { start: { line: 6, column: 0 }, end: { line: 7, column: 0 } },
      },
      s: { "0": 3, "1": 0 },
    },
  }));
  const report = analyzeCoverage(root, snapshot, { path });
  assert.equal(report.format, "istanbul");
  assert.deepEqual(
    report.records.map((record) => [record.symbol, record.status]),
    [
      ["src/a.ts#covered", "covered"],
      ["src/a.ts#uncovered", "uncovered"],
      ["src/b.ts#unknown", "unknown"],
    ],
  );
  assert.equal(report.summary.unknown, 1);
  assert.equal(report.summary.covered, 1);
});

test("V8 byte ranges join to symbol spans", (t) => {
  const root = workspace(t);
  const path = join(root, "v8");
  mkdirSync(path);
  writeFileSync(join(path, "coverage.json"), JSON.stringify({
    result: [{
      url: `file://${join(root, "src", "a.ts")}`,
      functions: [{ ranges: [{ startOffset: 0, endOffset: 40, count: 1 }, { startOffset: 41, endOffset: 80, count: 0 }] }],
    }],
  }));
  const report = analyzeCoverage(root, snapshot, { path });
  assert.equal(report.format, "v8");
  assert.equal(report.records.find((record) => record.symbol === "src/a.ts#covered")?.status, "covered");
  assert.equal(report.records.find((record) => record.symbol === "src/a.ts#uncovered")?.status, "uncovered");
});

test("normalized input and deterministic bytes", (t) => {
  const root = workspace(t);
  const path = join(root, "coverage.json");
  writeFileSync(path, JSON.stringify({
    files: {
      "src/a.ts": { functions: [{ start: 0, end: 40, count: 2 }] },
    },
  }));
  const first = analyzeCoverage(root, snapshot, { path });
  const second = analyzeCoverage(root, snapshot, { path });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.match(first.inputHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(first.records.find((record) => record.symbol === "src/a.ts#uncovered")?.status, "uncovered");
});

test("a bundle URL without a source map leaves source symbols unknown", (t) => {
  const root = workspace(t);
  const path = join(root, "v8");
  mkdirSync(path);
  writeFileSync(join(path, "coverage.json"), JSON.stringify({
    result: [{
      url: `file://${join(root, ".next", "static", "chunks", "main.js")}`,
      functions: [{ ranges: [{ startOffset: 0, endOffset: 100, count: 1 }] }],
    }],
  }));
  const report = analyzeCoverage(root, snapshot, { path });
  assert.ok(report.records.every((record) => record.status === "unknown"));
  assert.equal(report.summary.unknown, snapshot.symbols.length);
  assert.ok(report.files.some((file) => file.file.endsWith("main.js")));
});

test("live uncovered symbols become cold-code advisories", (t) => {
  const root = workspace(t);
  const path = join(root, "coverage-final.json");
  writeFileSync(path, JSON.stringify({
    [join(root, "src", "a.ts")]: {
      path: join(root, "src", "a.ts"),
      statementMap: {
        "0": { start: { line: 1, column: 0 }, end: { line: 2, column: 0 } },
        "1": { start: { line: 6, column: 0 }, end: { line: 7, column: 0 } },
      },
      s: { "0": 3, "1": 0 },
    },
  }));
  const report = analyzeCoverage(root, { ...snapshot, live: ["src/a.ts#uncovered"] }, { path });
  assert.equal(report.schemaVersion, "1.1");
  assert.deepEqual(report.advisories, [{
    code: "cold-code",
    symbol: "src/a.ts#uncovered",
    file: "src/a.ts",
  }]);
});

test("missing input is an error, not empty coverage", (t) => {
  const root = workspace(t);
  assert.throws(() => analyzeCoverage(root, snapshot, { path: "missing.json" }), /does not exist/);
});
