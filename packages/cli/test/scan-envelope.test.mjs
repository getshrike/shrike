import assert from "node:assert/strict";
import { test } from "node:test";

import { splitScanResponse } from "../src/commands/scan.ts";
import { parseEngineLine } from "../src/engine.ts";

const ID = "req_scan_envelope";

function projection() {
  return {
    files: ["src/a.ts"],
    generatedFiles: [],
    unparsedFiles: [],
    unknowns: [],
    modules: [{ path: "src/a.ts", specifiers: [] }],
    entries: [],
    moduleKeys: ["src/a.ts#a"],
    liveModules: [],
    diagnostics: [],
    candidateCount: 1,
    unusedFileCount: 0,
  };
}

/** Build an engine response exactly as dispatch.rs writes it. */
function response({ input = projection(), extraTail = "", lengthField = true } = {}) {
  const bytes = Buffer.from(JSON.stringify(input), "utf8");
  const prefix = Buffer.from(`{"protocolVersion":"1.0","id":${JSON.stringify(ID)},"ok":true,"result":`);
  const parts = [
    prefix,
    Buffer.from('{"snapshot":{"files":[{"path":"src/a.ts"}]},"diagnostics":[],"candidates":[]'),
    Buffer.from(',"dependencyInput":'),
    bytes,
  ];
  if (lengthField) {
    parts.push(Buffer.from(',"dependencyInputBytes":"'));
    parts.push(Buffer.from(bytes.length.toString(16).padStart(16, "0"), "ascii"));
    parts.push(Buffer.from('"'));
  }
  parts.push(Buffer.from(extraTail));
  parts.push(Buffer.from("}"));
  parts.push(Buffer.from(',"error":null}\n'));
  return Buffer.concat(parts);
}

test("length-prefixed fast path splices without decoding the snapshot", () => {
  const split = splitScanResponse(response(), ID);
  assert.ok(split, "the declared envelope must take the fast path");
  assert.equal(split.path, "length-prefixed");
  assert.equal(
    split.resultPrefix.toString("utf8"),
    '{"snapshot":{"files":[{"path":"src/a.ts"}]},"diagnostics":[],"candidates":[]',
  );
  const projectionBytes = Buffer.byteLength(JSON.stringify(projection()), "utf8");
  const hex = projectionBytes.toString(16).padStart(16, "0");
  assert.equal(split.resultTail.toString("utf8"), `,"dependencyInputBytes":"${hex}"`);
  assert.deepEqual(split.input, projection());
});

test("a field after the projection keeps the fast path and is preserved", () => {
  const split = splitScanResponse(response({ extraTail: ',"futureField":1' }), ID);
  assert.ok(split);
  const projectionBytes = Buffer.byteLength(JSON.stringify(projection()), "utf8");
  const hex = projectionBytes.toString(16).padStart(16, "0");
  assert.equal(
    split.resultTail.toString("utf8"),
    `,"dependencyInputBytes":"${hex}","futureField":1`,
  );
  assert.deepEqual(split.input, projection());
});

test("a corrupt length falls back to the full decode", () => {
  const line = response();
  const field = Buffer.from(',"dependencyInputBytes":"');
  const at = line.lastIndexOf(field);
  line[at + field.length] = 0x7a; // z is not a hex digit
  assert.equal(splitScanResponse(line, ID), null);
});

test("an older engine without the length field falls back", () => {
  const line = response({ lengthField: false });
  assert.equal(splitScanResponse(line, ID), null);
  const result = parseEngineLine(line, ID);
  assert.equal(result.snapshot.files.length, 1);
  assert.deepEqual(result.candidates, []);
});

test("a mismatched request id is rejected", () => {
  assert.equal(splitScanResponse(response(), "req_other"), null);
});
