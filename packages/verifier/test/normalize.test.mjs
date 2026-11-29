import test from "node:test";
import assert from "node:assert/strict";

import { stripAnsi } from "../src/normalize.ts";

const ESC = String.fromCharCode(27);

test("stripAnsi removes CSI, OSC, and single-character escapes", () => {
  assert.equal(stripAnsi(`${ESC}[31mred${ESC}[0m`), "red");
  assert.equal(stripAnsi(`${ESC}]0;title\u0007done`), "done");
  assert.equal(stripAnsi(`${ESC}]0;title${ESC}\\done`), "done");
  assert.equal(stripAnsi(`${ESC}Mcursor`), "cursor");
});

test("link text between two OSC sequences is preserved", () => {
  const input = `${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\`;
  assert.equal(stripAnsi(input), "link");
});

test("a long run of OSC starts is stripped without backtracking", { timeout: 2000 }, () => {
  assert.equal(stripAnsi(`${ESC}]`.repeat(20000)), "");
});
