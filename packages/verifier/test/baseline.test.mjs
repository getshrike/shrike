import test from "node:test";
import assert from "node:assert/strict";

import { emptyBaseline, persistableBaseline } from "../src/baseline.ts";

function check(durationMs) {
  return {
    name: "typecheck",
    command: "tsc",
    status: "pass",
    exitCode: 0,
    durationMs,
    output: "",
    signature: null,
    timedOut: false,
    reruns: 0,
    flaky: false,
    required: true,
  };
}

test("persisted baselines are byte-identical across capture times", () => {
  const first = emptyBaseline("head", { createdAt: "2020-01-01T00:00:00Z", configHash: "cfg" });
  const second = emptyBaseline("head", { createdAt: "2026-01-01T00:00:00Z", configHash: "cfg" });
  assert.equal(
    JSON.stringify(persistableBaseline({ ...first, checks: [check(12)] })),
    JSON.stringify(persistableBaseline({ ...second, checks: [check(9876)] })),
  );
});

test("persistable baseline keeps the fields the comparison contract uses", () => {
  const persisted = persistableBaseline({
    ...emptyBaseline("head", { configHash: "cfg" }),
    checks: [check(50)],
  });
  assert.equal(persisted.head, "head");
  assert.equal(persisted.configHash, "cfg");
  assert.equal(persisted.capturedAt, "");
  assert.equal(persisted.checks[0]?.durationMs, 0);
  assert.equal(persisted.checks[0]?.status, "pass");
});
