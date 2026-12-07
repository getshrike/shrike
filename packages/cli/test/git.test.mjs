import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commitAll, createBranchWorktree, isDirty, linkWorktreeDependencies, pullRequestBase, remoteRefArgs } from "../src/git.ts";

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

test("remoteRefArgs ends option parsing before the ref", () => {
  assert.deepEqual(
    remoteRefArgs("ls-remote", ["--heads"], "shrike/cleanup-abc"),
    ["ls-remote", "--heads", "origin", "--", "shrike/cleanup-abc"],
  );
  assert.deepEqual(
    remoteRefArgs("fetch", ["--quiet"], "shrike/cleanup-abc"),
    ["fetch", "--quiet", "origin", "--", "shrike/cleanup-abc"],
  );
  assert.deepEqual(
    remoteRefArgs("push", ["-u"], "shrike/cleanup-abc"),
    ["push", "-u", "origin", "--", "shrike/cleanup-abc"],
  );
});

test("remoteRefArgs always places -- immediately before a caller ref", () => {
  const subcommands = ["ls-remote", "fetch", "push", "pull"];
  const flagSets = [[], ["--heads"], ["--quiet"], ["-u"], ["--force", "--prune"]];
  const refs = [
    "main",
    "shrike/cleanup-abc",
    "release/1.0",
    "origin",
    "a b",
    "",
    "-x",
    "--upload-pack=touch /tmp/pwned",
  ];
  for (const subcommand of subcommands) {
    for (const flags of flagSets) {
      for (const ref of refs) {
        const args = remoteRefArgs(subcommand, flags, ref);
        assert.deepEqual(
          args.slice(0, flags.length + 2),
          [subcommand, ...flags, "origin"],
          `${subcommand} ${flags.join(" ")} ${ref}: prefix`,
        );
        assert.equal(args[flags.length + 2], "--", `${subcommand} ${ref}: option terminator`);
        assert.equal(args.at(-1), ref, `${subcommand} ${ref}: caller ref is last`);
        assert.equal(args.length, flags.length + 4, `${subcommand} ${ref}: exact arity`);
      }
    }
  }
});

test("an option-like ref cannot smuggle --upload-pack into ls-remote", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "shrike-git-ref-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  git(directory, ["init", "-q"]);
  git(directory, ["config", "user.email", "test@example.com"]);
  git(directory, ["config", "user.name", "Test"]);
  git(directory, ["remote", "add", "origin", "."]);
  writeFileSync(join(directory, "f"), "x");
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-qm", "init"]);

  const payload = join(directory, "PWNED");
  const result = spawnSync("git", remoteRefArgs("ls-remote", ["--heads"], `--upload-pack=touch ${payload}`), {
    cwd: directory,
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
  assert.equal(existsSync(payload), false, "--upload-pack must be treated as a ref, not an option");
});

test("a branch worktree links the main checkout's installed dependencies", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "shrike-git-worktree-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  git(directory, ["init", "-q", "-b", "main"]);
  git(directory, ["config", "user.email", "test@example.com"]);
  git(directory, ["config", "user.name", "Test"]);
  writeFileSync(join(directory, ".gitignore"), "node_modules/\n");
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "fixture", private: true }));
  writeFileSync(join(directory, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');
  mkdirSync(join(directory, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(directory, "node_modules", "left-pad", "package.json"), "{}\n");
  mkdirSync(join(directory, "packages", "app", "node_modules"), { recursive: true });
  writeFileSync(join(directory, "packages", "app", "package.json"), "{}\n");
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-qm", "init"]);

  const worktree = createBranchWorktree(directory, "shrike-test-worktree", "HEAD");
  t.after(() => worktree.cleanup());
  const environment = linkWorktreeDependencies(directory, worktree.directory);
  assert.equal(environment.ready, true, environment.reason);
  assert.equal(existsSync(join(worktree.directory, "node_modules", "left-pad", "package.json")), true);
  assert.equal(existsSync(join(worktree.directory, "packages", "app", "node_modules")), true);
  assert.deepEqual(environment.linked, ["node_modules", "packages/app/node_modules"]);
  assert.equal(
    execFileSync("git", ["status", "--porcelain"], { cwd: worktree.directory, encoding: "utf8" }).trim(),
    "",
    "dependency links must not dirty the worktree",
  );
});

test("pullRequestBase strips exactly one remote prefix from every branch shape", () => {
  const remotes = ["origin", "upstream", "fork"];
  const branches = ["main", "master", "release/1.0", "feature/auth/login", "origin-like"];
  for (const remote of remotes) {
    for (const branch of branches) {
      assert.equal(
        pullRequestBase(`${remote}/${branch}`, [remote]),
        branch,
        `${remote}/${branch} with ${remote} configured`,
      );
      assert.equal(
        pullRequestBase(`${remote}/${branch}`, []),
        `${remote}/${branch}`,
        `${remote}/${branch} without remotes`,
      );
      assert.equal(
        pullRequestBase(`${remote}/${branch}`, [`other-${remote}`]),
        `${remote}/${branch}`,
        `${remote}/${branch} with a different remote`,
      );
    }
  }
  assert.equal(pullRequestBase("origin/release/1.0", ["origin", "upstream"]), "release/1.0");
  assert.equal(pullRequestBase("upstream/feature/a/b", ["origin", "upstream"]), "feature/a/b");
  assert.equal(pullRequestBase("/main", ["origin"]), "/main");
  assert.equal(pullRequestBase("", ["origin"]), "");
});
