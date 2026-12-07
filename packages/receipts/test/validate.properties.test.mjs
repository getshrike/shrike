import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { OUTCOMES } from "../src/validate/constants.ts";
import { validateReceipt } from "../src/validate.ts";

function fixture(name) {
  return JSON.parse(
    readFileSync(new URL(`../../../fixtures/receipts/${name}.json`, import.meta.url), "utf8"),
  );
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

test("the verified and revert-failed receipt clauses are exact for every outcome shape", () => {
  const base = fixture("verified");
  const check = base.checks[0];
  const rejected = fixture("rejected").rejected[0];
  const recovery = fixture("revert-failed").recovery;

  for (const outcome of OUTCOMES) {
    for (const checks of [[], [check]]) {
      for (const rejections of [[], [rejected]]) {
        for (const hasRecovery of [false, true]) {
          const receipt = clone(base);
          receipt.outcome = outcome;
          receipt.checks = clone(checks);
          receipt.rejected = clone(rejections);
          if (hasRecovery) receipt.recovery = clone(recovery);
          else delete receipt.recovery;

          const validation = validateReceipt(receipt);
          const expected =
            (outcome !== "verified" || (checks.length > 0 && rejections.length === 0)) &&
            (outcome !== "revert-failed" || hasRecovery);
          const label = `${outcome} checks=${checks.length} rejected=${rejections.length} recovery=${hasRecovery}`;
          assert.equal(validation.ok, expected, `${label}: ${validation.problems.join("; ")}`);

          if (outcome === "verified" && checks.length === 0) {
            assert.ok(
              validation.problems.some((problem) => problem.includes("at least one check")),
              `${label}: missing check count problem`,
            );
          }
          if (outcome === "verified" && rejections.length > 0) {
            assert.ok(
              validation.problems.some((problem) => problem.includes("must not have a rejected set")),
              `${label}: missing rejected set problem`,
            );
          }
          if (outcome === "revert-failed" && !hasRecovery) {
            assert.ok(
              validation.problems.some((problem) => problem.includes("must include recovery")),
              `${label}: missing recovery problem`,
            );
          }
        }
      }
    }
  }
});
