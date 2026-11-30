import test from "node:test";
import assert from "node:assert/strict";

import {
  lineColToUtf16,
  utf8ByteLength,
  utf8ByteOffsetToLineCol,
  utf8ByteOffsetToUtf16,
} from "../src/offsets.ts";

const text = "// 😀 CJK 漢字 café\nconst value = 1;\n";

test("counts UTF-8 bytes, not UTF-16 code units", () => {
  assert.equal(utf8ByteLength("abc"), 3);
  assert.equal(utf8ByteLength("é"), 2);
  assert.equal(utf8ByteLength("漢"), 3);
  assert.equal(utf8ByteLength("😀"), 4);
  assert.equal(utf8ByteLength(text), Buffer.byteLength(text, "utf8"));
});

test("translates byte offsets after multi-byte prefixes", () => {
  for (let index = 0; index <= text.length; index += 1) {
    if (/[\uDC00-\uDFFF]/.test(text[index] ?? "")) continue;
    const bytes = Buffer.byteLength(text.slice(0, index), "utf8");
    assert.equal(utf8ByteOffsetToUtf16(text, bytes), index);
  }
});

test("translates a byte offset into a zero-based line and character", () => {
  const start = Buffer.byteLength("// 😀 CJK 漢字 café\n", "utf8");
  assert.deepEqual(utf8ByteOffsetToLineCol(text, start), { line: 1, character: 0 });
  const end = start + Buffer.byteLength("const value", "utf8");
  assert.deepEqual(utf8ByteOffsetToLineCol(text, end), { line: 1, character: 11 });
});

test("round-trips line/character positions to UTF-16 indices", () => {
  const start = Buffer.byteLength("// 😀 CJK 漢字 café\n", "utf8");
  const position = utf8ByteOffsetToLineCol(text, start);
  assert.equal(lineColToUtf16(text, position.line, position.character), text.indexOf("const value"));
});

test("malformed and out-of-range offsets clamp", () => {
  assert.equal(utf8ByteOffsetToUtf16(text, -1), 0);
  assert.equal(utf8ByteOffsetToUtf16(text, 1.5), 0);
  assert.equal(utf8ByteOffsetToUtf16(text, 10_000), text.length);
  assert.deepEqual(utf8ByteOffsetToLineCol(text, 10_000), { line: 2, character: 0 });
  assert.equal(lineColToUtf16(text, 99, 0), text.length);
  assert.equal(lineColToUtf16(text, -1, 5), 0);
});
