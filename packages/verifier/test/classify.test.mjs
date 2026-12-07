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

test("the outcome lattice never verifies an unproven check", () => {
  const statuses = ["pass", "fail", "timeout", "error", "skipped"];
  const baselineStatuses = ["pass", "fail", "timeout", "error", "missing"];
  const signatures = ["sha256:same", "sha256:other", null];
  const verified = new Set(["pass", "improvement"]);
  const representatives = new Map();
  let cases = 0;

  for (const status of statuses) {
    for (const flaky of [false, true]) {
      for (const signature of signatures) {
        for (const baselineStatus of baselineStatuses) {
          for (const baselineSignature of baselineStatus === "missing" ? [null] : signatures) {
            for (const required of [true, false]) {
              const after = result({ status, flaky, signature, required });
              const baseline =
                baselineStatus === "missing"
                  ? undefined
                  : result({ status: baselineStatus, signature: baselineSignature });
              const classification = classifyCheck(after, baseline);
              const check = {
                ...after,
                baselineStatus,
                baselineSignature,
                classification,
              };
              const outcome = batchOutcome([check]);
              const proven = verified.has(classification);
              if (required) {
                assert.equal(
                  outcome === "verified",
                  proven,
                  `${status}/${flaky}/${signature}/${baselineStatus}/${baselineSignature}: ${outcome} ${classification}`,
                );
                assert.equal(
                  hasUnverifiedRequired([check]),
                  classification === "known-failure" || classification === "skipped",
                  `${status}/${baselineStatus}: unverified`,
                );
                if (classification === "error") assert.equal(outcome, "error");
                else if (
                  ["fail", "timeout", "new-failure"].includes(classification)
                ) {
                  assert.equal(outcome, "rejected", `${classification} must reject`);
                }
              } else {
                assert.equal(outcome, "verified", "advisory checks never downgrade");
                assert.equal(hasUnverifiedRequired([check]), false);
              }
              if (!representatives.has(classification)) representatives.set(classification, check);
              cases += 1;
            }
          }
        }
      }
    }
  }

  assert.deepEqual(
    [...representatives.keys()].sort(),
    ["error", "fail", "flaky", "improvement", "known-failure", "new-failure", "pass", "skipped", "timeout"],
    "every classification must be reachable from the input domain",
  );

  const categories = [...representatives.values()];
  for (const left of categories) {
    for (const right of categories) {
      const outcome = batchOutcome([left, right]);
      const proven = verified.has(left.classification) && verified.has(right.classification);
      assert.equal(
        outcome === "verified",
        proven,
        `${left.classification} + ${right.classification} -> ${outcome}`,
      );
    }
  }
  assert.ok(cases >= 700, `covered ${cases} input cases`);
});
