import test from "node:test";
import assert from "node:assert/strict";

import { typeAwareInputs } from "../src/commands/type-aware.ts";

test("type-aware inputs carry the declaration byte offset from the snapshot", () => {
  const snapshot = {
    candidates: ["src/a.ts#used"],
    unusedFiles: ["src/b.ts"],
    symbols: [
      { key: "src/a.ts#used", file: "src/a.ts", span: { start: 12 } },
      { key: "src/b.ts#dead", file: "src/b.ts", span: { start: 30 } },
    ],
  };
  assert.deepEqual(typeAwareInputs(snapshot), [
    { candidate: "src/a.ts#used", file: "src/a.ts", name: "used", byteOffset: 12 },
    { candidate: "src/b.ts#dead", file: "src/b.ts", name: "dead", byteOffset: 30 },
  ]);
});

test("a candidate without a symbol falls back to name lookup without an offset", () => {
  const snapshot = { candidates: ["src/a.ts#missing"], unusedFiles: [], symbols: [] };
  assert.deepEqual(typeAwareInputs(snapshot), [
    { candidate: "src/a.ts#missing", file: "src/a.ts", name: "missing" },
  ]);
});
