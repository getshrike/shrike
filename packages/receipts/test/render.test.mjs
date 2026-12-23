import test from "node:test";
import assert from "node:assert/strict";
import { escapeCell, renderPrBody, truncate } from "../src/render.ts";

test("escapeCell cannot break a Markdown table row", () => {
  assert.equal(escapeCell("a|b\nc"), "a\\|b c");
  assert.equal(escapeCell("  plain  "), "plain");
});

test("truncate bounds output and preserves surrogate pairs", () => {
  assert.equal(truncate("abcdef", 5), "abcd…");
  assert.equal(truncate("ab😀cd", 4), "ab😀…");
  assert.equal([...truncate("ab😀cd", 4)].length, 4);
  assert.equal(truncate("short", 10), "short");
});

test("a PR body says when no check built or ran the project", () => {
  const context = {
    planId: "plan", branch: "cleanup", baseRef: "main", headCommit: "abc",
    orphanDelta: 0, batches: [], rejected: [], receipts: [],
  };
  assert.match(renderPrBody({ ...context, staticChecksOnly: true }), /No check built or ran the project/);
  assert.doesNotMatch(renderPrBody({ ...context, staticChecksOnly: false }), /No check built or ran/);
  assert.equal(renderPrBody(context), renderPrBody({ ...context, staticChecksOnly: false }));
});
