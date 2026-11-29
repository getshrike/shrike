import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyFlagAges } from "../src/flag-age.ts";

const AUTHORED = 1_577_836_800; // 2020-01-01T00:00:00Z
const DAY_MS = 86_400_000;

function git(cwd, args, env = {}) {
  execFileSync("git", args, { cwd, stdio: "ignore", env: { ...process.env, ...env } });
}

function report(flags) {
  return {
    schemaVersion: "1.1",
    graphHash: `blake3:${"0".repeat(64)}`,
    flags,
    summary: { flags: flags.length, retirable: flags.length, dynamicFiles: 0 },
    diagnostics: [],
  };
}

test("flag age comes from the oldest read site", () => {
  const directory = mkdtempSync(join(tmpdir(), "shrike-flag-age-"));
  try {
    git(directory, ["init", "-q", "-b", "main"]);
    git(directory, ["config", "user.email", "age@shrike.local"]);
    git(directory, ["config", "user.name", "Age"]);
    mkdirSync(join(directory, "src"));
    writeFileSync(
      join(directory, "src", "a.ts"),
      "const OLD_FLAG = true;\nexport const value = OLD_FLAG;\n",
    );
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-qm", "old flag"], {
      GIT_AUTHOR_DATE: `${AUTHORED} +0000`,
      GIT_COMMITTER_DATE: `${AUTHORED} +0000`,
    });
    const aged = applyFlagAges(
      directory,
      report([{
        name: "OLD_FLAG",
        provider: "config",
        state: "on",
        dynamic: false,
        retirement: ["literal-constant"],
        readSites: [{ file: "src/a.ts", span: { line: 2 } }],
      }]),
      AUTHORED * 1000 + 100 * DAY_MS,
    );
    assert.equal(aged.flags[0].ageDays, 100);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("max age keeps old and unknown flags", () => {
  const directory = mkdtempSync(join(tmpdir(), "shrike-flag-age-"));
  try {
    git(directory, ["init", "-q", "-b", "main"]);
    git(directory, ["config", "user.email", "age@shrike.local"]);
    git(directory, ["config", "user.name", "Age"]);
    mkdirSync(join(directory, "src"));
    writeFileSync(
      join(directory, "src", "a.ts"),
      "const OLD_FLAG = true;\nexport const oldValue = OLD_FLAG;\n",
    );
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-qm", "old flag"], {
      GIT_AUTHOR_DATE: `${AUTHORED} +0000`,
      GIT_COMMITTER_DATE: `${AUTHORED} +0000`,
    });
    writeFileSync(
      join(directory, "src", "a.ts"),
      "const OLD_FLAG = true;\nexport const oldValue = OLD_FLAG;\nconst NEW_FLAG = true;\nexport const newValue = NEW_FLAG;\n",
    );
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-qm", "new flag"], {
      GIT_AUTHOR_DATE: `${AUTHORED + 60 * 86_400} +0000`,
      GIT_COMMITTER_DATE: `${AUTHORED + 60 * 86_400} +0000`,
    });
    const aged = applyFlagAges(
      directory,
      report([
        {
          name: "OLD_FLAG",
          provider: "config",
          state: "on",
          dynamic: false,
          retirement: ["literal-constant"],
          readSites: [{ file: "src/a.ts", span: { line: 2 } }],
        },
        {
          name: "NEW_FLAG",
          provider: "config",
          state: "on",
          dynamic: false,
          retirement: ["literal-constant"],
          readSites: [{ file: "src/a.ts", span: { line: 4 } }],
        },
        {
          name: "UNKNOWN_AGE",
          provider: "config",
          state: "unknown",
          dynamic: false,
          retirement: ["defined-never-read"],
          readSites: [],
        },
      ]),
      AUTHORED * 1000 + 100 * DAY_MS,
      50,
    );
    assert.deepEqual(
      aged.flags.map((flag) => [flag.name, flag.ageDays]),
      [["OLD_FLAG", 100], ["UNKNOWN_AGE", null]],
    );
    assert.equal(aged.summary.flags, 2);
    assert.equal(aged.summary.retirable, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("missing git history leaves ageDays null", () => {
  const directory = mkdtempSync(join(tmpdir(), "shrike-flag-age-"));
  try {
    const aged = applyFlagAges(
      directory,
      report([{
        name: "OLD_FLAG",
        provider: "config",
        state: "on",
        dynamic: false,
        retirement: ["literal-constant"],
        readSites: [{ file: "src/a.ts", span: { line: 2 } }],
      }]),
      AUTHORED * 1000,
    );
    assert.equal(aged.flags[0].ageDays, null);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a flag with no read site falls back to its branch span", () => {
  const directory = mkdtempSync(join(tmpdir(), "shrike-flag-age-"));
  try {
    git(directory, ["init", "-q", "-b", "main"]);
    git(directory, ["config", "user.email", "age@shrike.local"]);
    git(directory, ["config", "user.name", "Age"]);
    mkdirSync(join(directory, "src"));
    writeFileSync(join(directory, "src", "a.ts"), "if (OLD_FLAG) {\n  work();\n}\n");
    git(directory, ["add", "-A"]);
    git(directory, ["commit", "-qm", "old branch"], {
      GIT_AUTHOR_DATE: `${AUTHORED} +0000`,
      GIT_COMMITTER_DATE: `${AUTHORED} +0000`,
    });
    const aged = applyFlagAges(
      directory,
      report([{
        name: "OLD_FLAG",
        provider: "config",
        state: "unknown",
        dynamic: false,
        retirement: ["literal-constant"],
        readSites: [],
        branches: [{
          file: "src/a.ts",
          span: { start: 0, end: 1, line: 1, column: 1 },
          dead: "then",
        }],
      }]),
      AUTHORED * 1000 + 7 * DAY_MS,
    );
    assert.equal(aged.flags[0].ageDays, 7);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
