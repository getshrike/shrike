import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deadBranchRemovals } from "../src/commands/branches.ts";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-branches-clean-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  return root;
}

function spanOf(source, needle, length) {
  const start = source.indexOf(needle);
  assert.ok(start >= 0, `missing needle: ${needle}`);
  const end = start + length;
  return {
    start,
    end,
    line: source.slice(0, start).split("\n").length,
    endLine: source.slice(0, end).replace(/\n$/, "").split("\n").length,
  };
}

function snapshot(records) {
  return { files: [{ path: "src/a.ts", deadBranches: records }] };
}

test("a valid literal dead branch becomes a removal with the exact span", (t) => {
  const root = workspace(t);
  const source = "if (false) {\n  dead();\n}\nconst live = 1;\n";
  writeFileSync(join(root, "src", "a.ts"), source);
  const whole = spanOf(source, "if (false)", source.indexOf("}") + 1);
  const result = deadBranchRemovals(snapshot([{
    test: "false",
    branch: "then",
    span: whole,
    removalSpan: whole,
  }]), root);
  assert.equal(result.removals.length, 1);
  assert.equal(result.removals[0].subject, "src/a.ts#then@1");
  assert.equal(result.removals[0].start, 0);
  assert.deepEqual(result.skipped, []);
});

test("a stale removal span is skipped instead of editing the wrong text", (t) => {
  const root = workspace(t);
  const source = "if (false) {\n  dead();\n}\nconst live = 1;\n";
  writeFileSync(join(root, "src", "a.ts"), source);
  const statement = spanOf(source, "if (false)", source.indexOf("}") + 1);
  const stale = spanOf(source, "const live", "const live".length);
  const result = deadBranchRemovals(snapshot([{
    test: "false",
    branch: "then",
    span: statement,
    removalSpan: stale,
  }]), root);
  assert.deepEqual(result.removals, []);
  assert.deepEqual(result.skipped, ["src/a.ts#then@4"]);
});

test("a record whose literal does not match the branch is skipped", (t) => {
  const root = workspace(t);
  const source = "if (true) {\n  live();\n}\n";
  writeFileSync(join(root, "src", "a.ts"), source);
  const whole = spanOf(source, "if (true)", source.indexOf("}") + 1);
  const result = deadBranchRemovals(snapshot([{
    test: "false",
    branch: "then",
    span: whole,
    removalSpan: whole,
  }]), root);
  assert.deepEqual(result.removals, []);
  assert.equal(result.skipped.length, 1);
});

test("a missing file is skipped, not edited", (t) => {
  const root = workspace(t);
  const result = deadBranchRemovals(snapshot([{
    test: "false",
    branch: "then",
    span: { start: 0, end: 10, line: 1, endLine: 3 },
    removalSpan: { start: 0, end: 10, line: 1, endLine: 3 },
  }]), root);
  assert.deepEqual(result.removals, []);
  assert.deepEqual(result.skipped, ["src/a.ts#then@1"]);
});

test("generated and whole-file-dead files are not branch-removal subjects", (t) => {
  const root = workspace(t);
  const source = "if (false) {\n  dead();\n}\n";
  writeFileSync(join(root, "src", "a.ts"), source);
  const whole = spanOf(source, "if (false)", source.indexOf("}") + 1);
  const record = { test: "false", branch: "then", span: whole, removalSpan: whole };
  const result = deadBranchRemovals({
    files: [
      { path: "src/a.ts", generated: true, deadBranches: [record] },
      { path: "src/a.ts", deadBranches: [record] },
    ],
    unusedFiles: ["src/a.ts"],
  }, root);
  assert.deepEqual(result.removals, []);
  assert.deepEqual(result.skipped, []);
});

test("multi-byte UTF-8 before the branch keeps byte spans and line checks", (t) => {
  const root = workspace(t);
  const prefix = "// 😀 漢字 café\n";
  const source = `${prefix}if (false) {\n  dead();\n}\n`;
  writeFileSync(join(root, "src", "a.ts"), source);
  const startIndex = prefix.length;
  const endIndex = source.indexOf("}") + 1;
  const span = {
    start: Buffer.byteLength(source.slice(0, startIndex), "utf8"),
    end: Buffer.byteLength(source.slice(0, endIndex), "utf8"),
    line: 2,
    endLine: 4,
  };
  const result = deadBranchRemovals(snapshot([{
    test: "false",
    branch: "then",
    span,
    removalSpan: span,
  }]), root);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.removals.length, 1);
  assert.equal(result.removals[0].start, span.start);
  assert.equal(result.removals[0].partialStart, false);
  assert.equal(result.removals[0].partialEnd, false);
});
