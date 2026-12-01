import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cssItemRemovals, cssRemovals } from "../src/commands/css.ts";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-css-clean-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  return root;
}

function report(unusedClasses) {
  return {
    schemaVersion: "1.1",
    graphHash: `blake3:${"0".repeat(64)}`,
    unusedClasses,
    duplicateBlocks: [],
    brokenReferences: [],
    summary: { classes: 0, unused: 0, duplicates: 0, brokenReferences: 0 },
    diagnostics: [],
  };
}

test("classes sharing a rule span become one removal", (t) => {
  const root = workspace(t);
  const css = ".used { color: red; }\n.a, .b { color: blue; }\n";
  writeFileSync(join(root, "src", "a.module.css"), css);
  const start = css.indexOf(".a, .b");
  const end = css.indexOf("}", start) + 1;
  const span = { start, end, line: 2, endLine: 2 };
  const { removals, skipped } = cssRemovals(report([
    { name: "a", file: "src/a.module.css", span, removalSpan: span, deletable: true, reason: "unreferenced-class" },
    { name: "b", file: "src/a.module.css", span, removalSpan: span, deletable: true, reason: "unreferenced-class" },
  ]), root);
  assert.deepEqual(skipped, []);
  assert.equal(removals.length, 1);
  assert.deepEqual(removals[0].names, ["a", "b"]);
  assert.equal(removals[0].subject, "src/a.module.css#.a,.b");
  assert.equal(removals[0].start, start);
  assert.equal(removals[0].end, end);
});

test("advisory and malformed spans stay skipped", (t) => {
  const root = workspace(t);
  const css = ".used { color: red; }\n";
  writeFileSync(join(root, "src", "a.module.css"), css);
  const { removals, skipped } = cssRemovals(report([
    {
      name: "advisory",
      file: "src/a.module.css",
      span: { start: 0, end: 1, line: 1 },
      deletable: false,
      reason: "global-css",
    },
    {
      name: "broken",
      file: "src/a.module.css",
      span: { start: 0, end: 5, line: 1 },
      removalSpan: { start: 0, end: 5, line: 1 },
      deletable: true,
      reason: "unreferenced-class",
    },
  ]), root);
  assert.deepEqual(removals, []);
  assert.deepEqual(skipped, [
    "src/a.module.css#.advisory",
    "src/a.module.css#.broken",
  ]);
});

test("removals are sorted deterministically", (t) => {
  const root = workspace(t);
  const css = ".z { color: red; }\n.a { color: blue; }\n";
  writeFileSync(join(root, "src", "a.module.css"), css);
  const span = (needle) => {
    const start = css.indexOf(needle);
    return { start, end: css.indexOf("}", start) + 1, line: start === 0 ? 1 : 2, endLine: start === 0 ? 1 : 2 };
  };
  const { removals } = cssRemovals(report([
    { name: "z", file: "src/a.module.css", span: span(".z"), removalSpan: span(".z"), deletable: true, reason: "unreferenced-class" },
    { name: "a", file: "src/a.module.css", span: span(".a"), removalSpan: span(".a"), deletable: true, reason: "unreferenced-class" },
  ]), root);
  assert.deepEqual(removals.map((removal) => removal.names), [["z"], ["a"]]);
});

function item(name, file, span, overrides = {}) {
  return {
    name,
    file,
    span: { start: span.start, end: span.end, line: span.line, endLine: span.endLine },
    removalSpan: span,
    deletable: true,
    reason: "unreferenced",
    ...overrides,
  };
}

test("keyframes removal carries the whole block and a stable subject", (t) => {
  const root = workspace(t);
  const css = "@keyframes fade { from { opacity: 0; } }\n";
  writeFileSync(join(root, "src", "a.module.css"), css);
  const span = { start: 0, end: css.trimEnd().length, line: 1, endLine: 1 };
  const { removals, skipped } = cssItemRemovals(
    [item("fade", "src/a.module.css", span)],
    root,
    "remove-keyframes",
  );
  assert.deepEqual(skipped, []);
  assert.equal(removals.length, 1);
  assert.equal(removals[0].subject, "src/a.module.css#@keyframes fade");
  assert.equal(removals[0].label, "@keyframes fade");
  assert.equal(css.slice(removals[0].start, removals[0].end), "@keyframes fade { from { opacity: 0; } }");
});

test("font-face removal carries the whole at-rule", (t) => {
  const root = workspace(t);
  const css = "@font-face {\n  font-family: \"Unused\";\n  src: url(x.woff2);\n}\n";
  writeFileSync(join(root, "src", "a.module.css"), css);
  const span = { start: 0, end: css.trimEnd().length, line: 1, endLine: 4 };
  const { removals } = cssItemRemovals(
    [item("Unused", "src/a.module.css", span)],
    root,
    "remove-font-face",
  );
  assert.equal(removals[0].subject, "src/a.module.css#@font-face Unused");
  assert.equal(css.slice(removals[0].start, removals[0].end), css.trimEnd());
});

test("custom-property removal drops exactly its declaration line", (t) => {
  const root = workspace(t);
  const css = ".used {\n  color: red;\n  --unused-token: 1px;\n}\n";
  writeFileSync(join(root, "src", "a.module.css"), css);
  const start = css.indexOf("  --unused-token");
  const end = css.indexOf("\n", start) + 1;
  const span = { start, end, line: 3, endLine: 3 };
  const { removals } = cssItemRemovals(
    [item("--unused-token", "src/a.module.css", span)],
    root,
    "remove-css-token",
  );
  assert.equal(removals[0].subject, "src/a.module.css#--unused-token");
  assert.equal(css.slice(removals[0].start, removals[0].end), "  --unused-token: 1px;\n");
});

test("css item removals skip advisory entries and stale spans", (t) => {
  const root = workspace(t);
  const css = ".used { color: red; }\n";
  writeFileSync(join(root, "src", "a.module.css"), css);
  const span = { start: 0, end: css.trimEnd().length, line: 1, endLine: 1 };
  const { removals, skipped } = cssItemRemovals(
    [
      item("advisory", "src/a.module.css", span, { deletable: false }),
      item("missing", "src/a.module.css", span, { removalSpan: undefined }),
      item("stale", "src/a.module.css", span),
    ],
    root,
    "remove-keyframes",
  );
  assert.deepEqual(removals, []);
  assert.deepEqual(skipped, [
    "src/a.module.css#@keyframes advisory",
    "src/a.module.css#@keyframes missing",
    "src/a.module.css#@keyframes stale",
  ]);
});

test("multi-byte UTF-8 before a rule keeps the byte span and exact text", (t) => {
  const root = workspace(t);
  const css = "/* 😀 CJK 漢字 café */\n.used { color: red; }\n.a { color: blue; }\n";
  writeFileSync(join(root, "src", "a.module.css"), css);
  const startIndex = css.indexOf(".a {");
  const endIndex = css.indexOf("}", startIndex) + 1;
  const span = {
    start: Buffer.byteLength(css.slice(0, startIndex), "utf8"),
    end: Buffer.byteLength(css.slice(0, endIndex), "utf8"),
    line: 3,
    endLine: 3,
  };
  const { removals, skipped } = cssRemovals(report([
    { name: "a", file: "src/a.module.css", span, removalSpan: span, deletable: true, reason: "unreferenced-class" },
  ]), root);
  assert.deepEqual(skipped, []);
  assert.equal(removals.length, 1, "a multi-byte prefix must not hide a valid rule");
  assert.equal(removals[0].start, span.start, "byte offsets must be preserved for the applier");
  assert.equal(removals[0].end, span.end);
  assert.equal(removals[0].names[0], "a");
});
