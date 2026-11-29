import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { churnByFile, coverageBasisPoints } from "../src/health-inputs.ts";

test("coverage status maps to basis points and unknown is omitted", () => {
  const records = [
    { symbol: "src/a.ts#covered", file: "src/a.ts", status: "covered" },
    { symbol: "src/a.ts#partial", file: "src/a.ts", status: "partial" },
    { symbol: "src/a.ts#uncovered", file: "src/a.ts", status: "uncovered" },
    { symbol: "src/b.ts#unknown", file: "src/b.ts", status: "unknown" },
  ];
  assert.deepEqual(coverageBasisPoints(records), [
    { symbol: "src/a.ts#covered", coveredBasisPoints: 10_000 },
    { symbol: "src/a.ts#partial", coveredBasisPoints: 5_000 },
    { symbol: "src/a.ts#uncovered", coveredBasisPoints: 0 },
  ]);
});

test("churn counts commits per file in the window", () => {
  const directory = mkdtempSync(join(tmpdir(), "shrike-churn-"));
  try {
    const git = (args) => execFileSync("git", args, { cwd: directory, stdio: "ignore" });
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "churn@shrike.local"]);
    git(["config", "user.name", "Churn"]);
    mkdirSync(join(directory, "src"));
    writeFileSync(join(directory, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(directory, "src", "b.ts"), "export const b = 1;\n");
    git(["add", "-A"]);
    git(["commit", "-qm", "first"]);
    writeFileSync(join(directory, "src", "a.ts"), "export const a = 2;\n");
    git(["add", "-A"]);
    git(["commit", "-qm", "second"]);
    writeFileSync(join(directory, "src", "a.ts"), "export const a = 3;\n");
    git(["add", "-A"]);
    git(["commit", "-qm", "third"]);
    assert.deepEqual(churnByFile(directory, 3650), [
      { file: "src/a.ts", commits: 3 },
      { file: "src/b.ts", commits: 1 },
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("missing git history has no churn", () => {
  const directory = mkdtempSync(join(tmpdir(), "shrike-churn-"));
  try {
    assert.deepEqual(churnByFile(directory, 90), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
