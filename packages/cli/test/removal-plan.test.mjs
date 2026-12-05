import assert from "node:assert/strict";
import { test } from "node:test";

import {
  byteSpanToUtf16, plannedSpans, spanText, validByteSpan,
} from "../src/removal-plan.ts";

const snapshot = {
  files: [{ path: "src/a.ts", lines: 10 }],
  symbols: [],
  candidates: [],
  unusedFiles: [],
  entries: [],
  proofs: [],
  unknowns: [],
  internalOnly: [],
  diagnostics: [],
  graphHash: "blake3:0",
};

test("plannedSpans clamps to the file record once for every action", () => {
  const spans = plannedSpans([
    { file: "src/a.ts", startLine: 3, endLine: 99 },
    { file: "src/missing.ts", startLine: -2, endLine: 4 },
  ], snapshot);
  assert.deepEqual(spans, [
    { file: "src/a.ts", startLine: 3, endLine: 10 },
    { file: "src/missing.ts", startLine: 1, endLine: 4 },
  ]);
});

test("plannedSpans preserves partial-line flags only when declared", () => {
  const spans = plannedSpans([
    { file: "src/a.ts", startLine: 2, endLine: 3, partialStart: true, partialEnd: false },
    { file: "src/a.ts", startLine: 4, endLine: 5 },
  ], snapshot);
  assert.deepEqual(spans[0], {
    file: "src/a.ts", startLine: 2, endLine: 3, partialStart: true, partialEnd: false,
  });
  assert.equal("partialStart" in spans[1], false);
});

test("one byte-to-UTF-16 bridge reads the exact span", () => {
  const source = "// 😀 漢字 café\n.a { color: red; }\n";
  const startIndex = source.indexOf(".a {");
  const endIndex = source.indexOf("}", startIndex) + 1;
  const start = Buffer.byteLength(source.slice(0, startIndex), "utf8");
  const end = Buffer.byteLength(source.slice(0, endIndex), "utf8");
  assert.equal(validByteSpan(source, start, end), true);
  assert.equal(validByteSpan(source, start, Buffer.byteLength(source, "utf8") + 1), false);
  assert.deepEqual(byteSpanToUtf16(source, start, end), { start: startIndex, end: endIndex });
  assert.equal(spanText(source, start, end), ".a { color: red; }");
});

test("every UTF-8 code-point boundary round-trips through the byte bridge", () => {
  // Regression property for the byte-span fix: a span may start or end after
  // any code point, not only at an ASCII boundary. Generate mixed-width text
  // deterministically and check every pair of boundaries.
  const alphabet = [
    "a", "Z", "0", " ", "\n", "\t",
    "é", "ñ", "ß",           // two-byte
    "漢", "字", "カ", "ー",    // three-byte
    "😀", "🧪", "🚀",          // four-byte surrogate pairs
    "\u0301",                 // combining mark
  ];
  let state = 0x9e3779b9;
  const next = () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state;
  };
  for (let round = 0; round < 24; round += 1) {
    const length = 1 + (next() % 40);
    let source = "";
    for (let index = 0; index < length; index += 1) {
      source += alphabet[next() % alphabet.length];
    }
    const boundaries = [0];
    for (let index = 0; index < source.length; index += 1) {
      const code = source.codePointAt(index);
      if (code > 0xffff) index += 1;
      boundaries.push(index + 1);
    }
    const byteOffsets = boundaries.map((index) => Buffer.byteLength(source.slice(0, index), "utf8"));
    assert.equal(byteOffsets.at(-1), Buffer.byteLength(source, "utf8"));
    for (let startIndex = 0; startIndex < boundaries.length; startIndex += 1) {
      for (let endIndex = startIndex + 1; endIndex < boundaries.length; endIndex += 1) {
        const start = byteOffsets[startIndex];
        const end = byteOffsets[endIndex];
        assert.equal(validByteSpan(source, start, end), true);
        assert.deepEqual(byteSpanToUtf16(source, start, end), {
          start: boundaries[startIndex],
          end: boundaries[endIndex],
        });
        assert.equal(spanText(source, start, end), source.slice(boundaries[startIndex], boundaries[endIndex]));
      }
    }
    assert.equal(validByteSpan(source, 0, 0), false);
    assert.equal(validByteSpan(source, -1, 1), false);
    assert.equal(validByteSpan(source, 1, 0), false);
    assert.equal(validByteSpan(source, 0, Buffer.byteLength(source, "utf8") + 1), false);
  }
});
