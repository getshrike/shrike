import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { flagRemovals } from "../src/commands/flags.ts";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-flags-clean-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  return root;
}

function report(flags) {
  return {
    schemaVersion: "1.1",
    graphHash: `blake3:${"0".repeat(64)}`,
    flags,
    summary: { flags: flags.length, retirable: flags.length, dynamicFiles: 0 },
    diagnostics: [],
  };
}

function spanOf(source, needle) {
  const start = source.indexOf(needle);
  return {
    start,
    end: source.length,
    line: source.slice(0, start).split("\n").length,
    endLine: source.replace(/\n$/, "").split("\n").length,
  };
}

test("a literal guard with an empty live path is removable", (t) => {
  const root = workspace(t);
  const source = "const FEATURE = false;\nif (FEATURE) {\n  dead();\n}\n";
  writeFileSync(join(root, "src", "a.ts"), source);
  const span = spanOf(source, "if (FEATURE)");
  const { removals, skipped } = flagRemovals(report([{
    name: "FEATURE",
    provider: "config",
    state: "off",
    dynamic: false,
    retirement: ["literal-constant"],
    readSites: [],
    branches: [{ file: "src/a.ts", span, dead: "then", removalSpan: span }],
  }]), root);
  assert.deepEqual(skipped, []);
  assert.equal(removals.length, 1);
  assert.equal(removals[0].subject, "src/a.ts#FEATURE");
  assert.deepEqual(removals[0].dead, ["then"]);
  assert.equal(removals[0].start, span.start);
});

test("dynamic and non-literal flags stay skipped", (t) => {
  const root = workspace(t);
  const source = "const FEATURE = false;\nif (FEATURE) {\n  dead();\n}\n";
  writeFileSync(join(root, "src", "a.ts"), source);
  const span = spanOf(source, "if (FEATURE)");
  const base = {
    provider: "config",
    state: "off",
    readSites: [],
    branches: [{ file: "src/a.ts", span, dead: "then", removalSpan: span }],
  };
  const { removals, skipped } = flagRemovals(report([
    { ...base, name: "DYNAMIC", dynamic: true, retirement: ["literal-constant"] },
    { ...base, name: "UNKNOWN", dynamic: false, retirement: ["single-read-site"] },
  ]), root);
  assert.deepEqual(removals, []);
  assert.deepEqual(skipped, ["src/a.ts#DYNAMIC", "src/a.ts#UNKNOWN"]);
});

test("a malformed span is rejected", (t) => {
  const root = workspace(t);
  const source = "const FEATURE = false;\nif (FEATURE) {\n  dead();\n}\n";
  writeFileSync(join(root, "src", "a.ts"), source);
  const span = { start: 0, end: 5, line: 1, endLine: 1 };
  const { removals, skipped } = flagRemovals(report([{
    name: "FEATURE",
    provider: "config",
    state: "off",
    dynamic: false,
    retirement: ["literal-constant"],
    readSites: [],
    branches: [{ file: "src/a.ts", span, dead: "then", removalSpan: span }],
  }]), root);
  assert.deepEqual(removals, []);
  assert.deepEqual(skipped, ["src/a.ts#FEATURE"]);
});

test("multi-byte UTF-8 before the guard keeps the exact removal text", (t) => {
  const root = workspace(t);
  const source = "// 😀 CJK 漢字 café\nconst FEATURE = false;\nif (FEATURE) {\n  dead();\n}\n";
  writeFileSync(join(root, "src", "a.ts"), source);
  const startIndex = source.indexOf("if (FEATURE)");
  const endIndex = source.length;
  const span = {
    start: Buffer.byteLength(source.slice(0, startIndex), "utf8"),
    end: Buffer.byteLength(source.slice(0, endIndex), "utf8"),
    line: 3,
    endLine: 5,
  };
  const { removals, skipped } = flagRemovals(report([{
    name: "FEATURE",
    provider: "config",
    state: "off",
    dynamic: false,
    retirement: ["literal-constant"],
    readSites: [],
    branches: [{ file: "src/a.ts", span, dead: "then", removalSpan: span }],
  }]), root);
  assert.deepEqual(skipped, []);
  assert.equal(removals.length, 1);
  assert.equal(removals[0].start, span.start, "byte offsets must be preserved for the applier");
  assert.equal(source.slice(startIndex, endIndex).startsWith("if (FEATURE)"), true);
});
