import test from "node:test";
import assert from "node:assert/strict";

import {
  batchOutcome,
  classifyCheck,
  hasBlockingFailure,
  hasUnverifiedRequired,
  isUnverified,
} from "../src/index.ts";

function result(overrides = {}) {
  return {
    name: "test",
    command: "node --test",
    status: "pass",
    exitCode: 0,
    durationMs: 1,
    output: "",
    signature: null,
    timedOut: false,
    reruns: 0,
    flaky: false,
    required: true,
    ...overrides,
  };
}

function compared(overrides = {}) {
  return {
    ...result(overrides),
    baselineStatus: "pass",
    baselineSignature: null,
    classification: "pass",
    ...overrides,
  };
}

test("a stable baseline failure is known-failure, not a pass", () => {
  const check = classifyCheck(
    result({ status: "fail", exitCode: 1, signature: "sha256:same" }),
    result({ status: "fail", exitCode: 1, signature: "sha256:same" }),
  );
  assert.equal(check, "known-failure");
  assert.equal(isUnverified(check), true);
});

test("known-failure and skipped cannot produce a verified batch", () => {
  const known = [compared({ status: "fail", classification: "known-failure" })];
  const skipped = [compared({ status: "skipped", classification: "skipped" })];
  assert.equal(batchOutcome(known), "known-failure");
  assert.equal(batchOutcome(skipped), "skipped");
  assert.equal(hasUnverifiedRequired(known), true);
  assert.equal(hasUnverifiedRequired(skipped), true);
  assert.equal(hasBlockingFailure(known), false, "a known failure is not a regression");
});

test("all passing required checks produce verified", () => {
  assert.equal(batchOutcome([compared()]), "verified");
  assert.equal(hasUnverifiedRequired([compared()]), false);
});

test("an advisory known-failure does not downgrade the batch", () => {
  const advisory = compared({ required: false, status: "fail", classification: "known-failure" });
  assert.equal(batchOutcome([compared(), advisory]), "verified");
  assert.equal(hasUnverifiedRequired([compared(), advisory]), false);
});

test("a skipped required check is not blocking but is unverified", () => {
  const skipped = compared({ status: "skipped", classification: "skipped" });
  assert.equal(hasBlockingFailure([skipped]), false);
  assert.equal(hasUnverifiedRequired([skipped]), true);
});
