import assert from "node:assert/strict";
import { test } from "node:test";

import { styleOptions } from "../src/commands/analysis.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { DEFAULT_CLEANUP_OPTIONS } from "../src/cleanup.ts";

function args(values = {}) {
  return {
    positionals: [],
    values: new Map(Object.entries(values)),
    repeated: new Map(),
  };
}

test("style defaults to CSS Module scope and keeps global classes advisory", () => {
  assert.deepEqual(styleOptions(args(), DEFAULT_CONFIG), {
    scope: "module",
    allowUnused: false,
  });
});

test("style accepts global scope only when unused reporting is explicit", () => {
  assert.deepEqual(
    styleOptions(args({ "css-scope": "global", "allow-unused": true }), DEFAULT_CONFIG),
    { scope: "global", allowUnused: true },
  );
  assert.throws(
    () => styleOptions(args({ "allow-unused": true }), DEFAULT_CONFIG),
    /--allow-unused requires --css-scope global/,
  );
});

test("style rejects an unknown scope", () => {
  assert.throws(
    () => styleOptions(args({ "css-scope": "scoped" }), DEFAULT_CONFIG),
    /invalid --css-scope value: scoped/,
  );
});

test("the host cleanup default table pins guardAndGo true", () => {
  assert.equal(DEFAULT_CLEANUP_OPTIONS.guardAndGo, true);
  assert.equal(DEFAULT_CONFIG.cleanup.guardAndGo, true);
  assert.equal(DEFAULT_CLEANUP_OPTIONS.requireRemovalAssertion, false);
  assert.equal(DEFAULT_CLEANUP_OPTIONS.confidenceThreshold, undefined);
  assert.deepEqual(DEFAULT_CLEANUP_OPTIONS.dependencies, []);
});
