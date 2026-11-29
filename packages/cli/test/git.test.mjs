import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commitAll, isDirty, pullRequestBase } from "../src/git.ts";

const remotes = ["origin", "upstream"];

function git(cwd, args) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function repository() {
  const directory = mkdtempSync(join(tmpdir(), "shrike-git-"));
  git(directory, ["init", "-q"]);
  git(directory, ["config", "user.email", "test@example.com"]);
  git(directory, ["config", "user.name", "Test"]);
  mkdirSync(join(directory, "src"), { recursive: true });
  mkdirSync(join(directory, ".shrike", "cache"), { recursive: true });
  writeFileSync(join(directory, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(directory, ".shrike", "cache", "manifest.json"), "{}\n");
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-qm", "init"]);
  return directory;
}

test("pullRequestBase strips a configured remote from a tracking ref", () => {
  assert.equal(pullRequestBase("origin/main", remotes), "main");
  assert.equal(pullRequestBase("upstream/release/1.0", remotes), "release/1.0");
});

test("pullRequestBase keeps a local branch name unchanged", () => {
  assert.equal(pullRequestBase("main", remotes), "main");
  assert.equal(pullRequestBase("release/1.0", remotes), "release/1.0");
});

test("pullRequestBase keeps a branch whose prefix is not a remote", () => {
  assert.equal(pullRequestBase("release/1.0", ["origin"]), "release/1.0");
});

test("isDirty ignores modified shrike artifacts even when they are tracked", () => {
  const directory = repository();
  try {
    writeFileSync(join(directory, ".shrike", "cache", "manifest.json"), '{"warm":true}\n');
    assert.equal(isDirty(directory), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("isDirty ignores untracked shrike artifacts", () => {
  const directory = repository();
  try {
    mkdirSync(join(directory, ".shrike", "receipts"), { recursive: true });
    writeFileSync(join(directory, ".shrike", "receipts", "r.json"), "{}\n");
    assert.equal(isDirty(directory), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("isDirty reports a modified source file", () => {
  const directory = repository();
  try {
    writeFileSync(join(directory, "src", "a.ts"), "export const a = 2;\n");
    assert.equal(isDirty(directory), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("commitAll excludes an untracked .shrike directory that is gitignored", () => {
  const directory = mkdtempSync(join(tmpdir(), "shrike-git-"));
  try {
    git(directory, ["init", "-q"]);
    git(directory, ["config", "user.email", "test@example.com"]);
    git(directory, ["config", "user.name", "Test"]);
    writeFileSync(join(directory, ".gitignore"), ".shrike/\n");
    writeFileSync(join(directory, "a.ts"), "export const a = 1;\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-qm", "init"]);

    mkdirSync(join(directory, ".shrike", "receipts"), { recursive: true });
    writeFileSync(join(directory, ".shrike", "receipts", "r.json"), "{}\n");
    writeFileSync(join(directory, "a.ts"), "export const a = 2;\n");
    commitAll(directory, "cleanup");

    const files = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], {
      cwd: directory,
      encoding: "utf8",
    }).trim().split("\n").filter(Boolean);
    assert.deepEqual(files, ["a.ts"]);
    assert.equal(execFileSync("git", ["status", "--porcelain"], {
      cwd: directory,
      encoding: "utf8",
    }).trim(), "");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("commitAll leaves tracked .shrike changes out of the commit", () => {
  const directory = repository();
  try {
    writeFileSync(join(directory, ".shrike", "cache", "manifest.json"), '{"warm":true}\n');
    writeFileSync(join(directory, "src", "a.ts"), "export const a = 2;\n");
    commitAll(directory, "cleanup");

    const files = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], {
      cwd: directory,
      encoding: "utf8",
    }).trim().split("\n").filter(Boolean);
    assert.deepEqual(files, ["src/a.ts"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
