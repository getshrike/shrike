import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DEFAULT_CONFIG } from "../src/config.ts";
import { runCurrentStateAction } from "../src/receipts.ts";

function repo() {
  const root = mkdtempSync(join(tmpdir(), "shrike-receipts-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "receipt-fixture", private: true }));
  writeFileSync(join(root, "src", "dead.ts"), "export const dead = 1;\n");
  writeFileSync(join(root, "src", "other.ts"), "export const other = 2;\n");
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: root });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  return { root, head };
}

function input(root, head, overrides = {}) {
  return {
    root,
    head,
    graphHash: "blake3:" + "0".repeat(64),
    config: DEFAULT_CONFIG,
    branch: `shrike/test-${Math.random().toString(16).slice(2)}`,
    batchId: "batch_test",
    action: "remove-file",
    symbols: ["src/dead.ts#__module__"],
    files: ["src/dead.ts"],
    checks: [{ name: "smoke", command: "node -e \"process.exit(0)\"", timeoutMs: 30_000, required: true }],
    planned: [{ file: "src/dead.ts", startLine: 1, endLine: 1 }],
    apply: (workingRoot) => {
      rmSync(join(workingRoot, "src", "dead.ts"));
      return 1;
    },
    evidence: [],
    gaps: [],
    rejectionReason: "test removal regressed a check",
    commitMessage: "shrike: test removal",
    ...overrides,
  };
}

test("verified file-scoped action writes a receipt with a complete deletion", async () => {
  const { root, head } = repo();
  const cwd = process.cwd();
  process.chdir(root);
  try {
    const result = await runCurrentStateAction(input(root, head));
    assert.equal(result.outcome, "verified");
    assert.equal(result.deletion.verdict, "complete");
    const receipt = JSON.parse(readFileSync(result.receiptPath, "utf8"));
    assert.equal(receipt.outcome, "verified");
    assert.equal(receipt.batch.action, "remove-file");
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("an afterApply rejection is recorded and the action is not verified", async () => {
  const { root, head } = repo();
  const cwd = process.cwd();
  process.chdir(root);
  try {
    const result = await runCurrentStateAction(input(root, head, {
      afterApply: () => [{
        check: "lockfile", signature: "failed", reason: "lockfile regressed",
        symbols: ["src/dead.ts#__module__"], files: ["src/dead.ts"],
      }],
    }));
    assert.equal(result.outcome, "rejected");
    assert.equal(result.rejected[0].check, "lockfile");
    const receipt = JSON.parse(readFileSync(result.receiptPath, "utf8"));
    assert.equal(receipt.outcome, "rejected");
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a removal outside the plan is rejected even when checks pass", async () => {
  const { root, head } = repo();
  const cwd = process.cwd();
  process.chdir(root);
  try {
    const result = await runCurrentStateAction(input(root, head, {
      coverage: "files",
      files: ["src/dead.ts"],
      apply: (workingRoot) => {
        rmSync(join(workingRoot, "src", "other.ts"));
        return 1;
      },
    }));
    assert.equal(result.outcome, "rejected");
    assert.equal(result.deletion.verdict, "out-of-scope-deletion");
    assert.ok(result.rejected.some((item) => item.check === "deletion-coverage"));
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test("an async afterApply can contribute checks to the receipt", async () => {
  const { root, head } = repo();
  const cwd = process.cwd();
  process.chdir(root);
  try {
    const result = await runCurrentStateAction(input(root, head, {
      afterApply: async () => ({
        rejections: [],
        prependChecks: [{
          name: "lockfile", command: "npm install --package-lock-only",
          status: "pass", exitCode: 0, durationMs: 1, output: "",
          signature: null, timedOut: false, reruns: 0, flaky: false, required: true,
          baselineStatus: "missing", baselineSignature: null, classification: "pass",
        }],
      }),
    }));
    assert.equal(result.outcome, "verified");
    const receipt = JSON.parse(readFileSync(result.receiptPath, "utf8"));
    assert.equal(receipt.checks[0].name, "lockfile");
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
});
