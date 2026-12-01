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
