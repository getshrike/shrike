import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { resolveCli } from "../src/cli.ts";
import { baseRef } from "../src/inputs.ts";
import { commitEnv, runPrune } from "../src/prune.ts";

function scratch(name) {
  return mkdtempSync(join(tmpdir(), `shrike-action-property-${name}-`));
}

function write(root, path, content, mode = 0o644) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, { encoding: "utf8", mode });
  chmodSync(full, mode);
  return full;
}

function withEnv(values, body) {
  const saved = new Map();
  for (const key of Object.keys(values)) {
    saved.set(key, process.env[key]);
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return body();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function projectPackage(root, shape) {
  write(root, "package.json", JSON.stringify({ name: "app", private: true }));
  const pkg = join(root, "node_modules", "getshrike");
  write(pkg, "dist/index.js", "export {};\n");
  write(pkg, "bin/shrike.mjs", "process.exit(0);\n", 0o644);
  const manifest = { name: "getshrike", version: "1.0.0", type: "module" };
  if (shape === "exports-with-manifest") {
    manifest.exports = { ".": "./dist/index.js", "./package.json": "./package.json" };
  } else if (shape === "exports-main") {
    manifest.exports = { ".": "./dist/index.js" };
  } else if (shape === "main") {
    manifest.main = "dist/index.js";
  }
  write(pkg, "package.json", JSON.stringify(manifest));
  return pkg;
}

test("resolveCli follows configuration precedence for every launcher shape", () => {
  for (const extension of [".js", ".mjs", ".cjs", ".MJS"]) {
    const root = scratch("launcher");
    try {
      const launcher = join(root, `launcher${extension}`);
      writeFileSync(launcher, "process.exit(0);\n");
      withEnv({ SHRIKE_CLI: launcher }, () => {
        assert.deepEqual(resolveCli(root), {
          command: process.execPath,
          args: [launcher],
        });
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  for (const command of ["/opt/bin/shrike", "shrike-wrapper"]) {
    const root = scratch("direct");
    try {
      withEnv({ SHRIKE_CLI: command }, () => {
        assert.deepEqual(resolveCli(root), { command, args: [] });
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("resolveCli prefers a project install and falls back to PATH only when its launcher is absent", () => {
  for (const shape of ["exports-with-manifest", "exports-main", "main"]) {
    const root = scratch("project");
    try {
      projectPackage(root, shape);
      const empty = join(root, "empty-bin");
      mkdirSync(empty);
      withEnv({ SHRIKE_CLI: undefined, PATH: empty }, () => {
        assert.deepEqual(resolveCli(root), {
          command: process.execPath,
          args: [join(root, "node_modules", "getshrike", "bin", "shrike.mjs")],
        });
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const pathRoot = scratch("path");
  try {
    write(pathRoot, "bin/shrike", "#!/usr/bin/env node\n", 0o755);
    const empty = join(pathRoot, "project");
    mkdirSync(empty);
    write(empty, "package.json", JSON.stringify({ name: "app", private: true }));
    withEnv(
      {
        SHRIKE_CLI: undefined,
        PATH: `${join(pathRoot, "bin")}${delimiter}${process.env.PATH ?? ""}`,
      },
      () => {
        assert.deepEqual(resolveCli(empty), { command: "shrike", args: [] });
      },
    );
  } finally {
    rmSync(pathRoot, { recursive: true, force: true });
  }
});

test("a configured JavaScript launcher runs through node without an executable bit", () => {
  const root = scratch("exec");
  try {
    const marker = join(root, "marker.json");
    const launcher = join(root, "launcher.mjs");
    writeFileSync(
      launcher,
      `import { writeFileSync } from "node:fs";\n` +
        `writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));\n`,
      { mode: 0o644 },
    );
    chmodSync(launcher, 0o644);
    withEnv({ SHRIKE_CLI: launcher }, () => {
      const invocation = resolveCli(root);
      assert.equal(invocation.command, process.execPath);
      const result = spawnSync(invocation.command, [...invocation.args, "--probe"], {
        cwd: root,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), ["--probe"]);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the base ref precedence is exact for every input combination", () => {
  const combinations = [
    { configured: "", env: {}, expected: "origin/main" },
    { configured: "", env: { GITHUB_BASE_REF: "develop" }, expected: "origin/develop" },
    { configured: "release/1", env: {}, expected: "release/1" },
    {
      configured: "release/1",
      env: { GITHUB_BASE_REF: "develop" },
      expected: "release/1",
    },
  ];
  for (const item of combinations) {
    assert.equal(baseRef(item.configured, item.env), item.expected);
  }
});

test("prune supplies a complete git identity exactly when the runner has none", () => {
  const root = scratch("identity");
  try {
    const init = spawnSync("git", ["init", "--quiet"], { cwd: root, encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    const gitEnv = {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: root,
      GIT_AUTHOR_NAME: undefined,
      GIT_AUTHOR_EMAIL: undefined,
      GIT_COMMITTER_NAME: undefined,
      GIT_COMMITTER_EMAIL: undefined,
    };
    withEnv(gitEnv, () => {
      assert.deepEqual(pick(commitEnv(root)), bot());
      assert.equal(process.env.GIT_AUTHOR_NAME, undefined, "the fallback does not mutate process.env");

      spawnSync("git", ["config", "user.name", "Repo User"], { cwd: root });
      spawnSync("git", ["config", "user.email", "repo@example.com"], { cwd: root });
      assert.deepEqual(pick(commitEnv(root)), {});
      rmSync(join(root, ".git", "config"), { force: true });

      withEnv({ GIT_AUTHOR_NAME: "Env Author", GIT_AUTHOR_EMAIL: "author@example.com" }, () => {
        spawnSync("git", ["init", "--quiet"], { cwd: root });
        withEnv(
          {
            GIT_COMMITTER_NAME: "Env Committer",
            GIT_COMMITTER_EMAIL: "committer@example.com",
          },
          () =>
            assert.deepEqual(pick(commitEnv(root)), {
              GIT_AUTHOR_NAME: "Env Author",
              GIT_AUTHOR_EMAIL: "author@example.com",
              GIT_COMMITTER_NAME: "Env Committer",
              GIT_COMMITTER_EMAIL: "committer@example.com",
            }),
        );
      });

      withEnv({ GIT_AUTHOR_NAME: "Partial", GIT_AUTHOR_EMAIL: undefined }, () => {
        assert.deepEqual(pick(commitEnv(root)), bot());
      });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function pick(environment) {
  const keys = [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
  ];
  return Object.fromEntries(keys.filter((key) => key in environment).map((key) => [key, environment[key]]));
}

function bot() {
  return {
    GIT_AUTHOR_NAME: "github-actions[bot]",
    GIT_AUTHOR_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
    GIT_COMMITTER_NAME: "github-actions[bot]",
    GIT_COMMITTER_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
  };
}

test("runPrune treats the CLI exit code as authoritative across failure and success shapes", () => {
  const cases = [
    {
      name: "verified",
      body: `console.log(JSON.stringify({ outcome: "verified", receipts: ["r1", "r2"] })); process.exit(0);`,
      status: 0,
      output: /outcome=verified/,
    },
    {
      name: "failed-after-json",
      body: `console.log(JSON.stringify({ outcome: "verified", receipts: [] })); process.exit(3);`,
      status: 3,
      output: /outcome=verified/,
    },
    {
      name: "invalid-json",
      body: `console.log("not json"); process.exit(0);`,
      status: 0,
      output: /outcome=unknown/,
    },
  ];
  for (const item of cases) {
    const root = scratch("prune");
    try {
      const cli = write(root, "cli.mjs", item.body);
      const outputPath = join(root, "output");
      const summaryPath = join(root, "summary");
      writeFileSync(outputPath, "");
      writeFileSync(summaryPath, "");
      withEnv(
        {
          SHRIKE_CLI: cli,
          GITHUB_OUTPUT: outputPath,
          GITHUB_STEP_SUMMARY: summaryPath,
          GITHUB_EVENT_NAME: undefined,
          GITHUB_EVENT_PATH: undefined,
        },
        () => assert.equal(runPrune(root, "origin/main"), item.status, item.name),
      );
      assert.match(readFileSync(outputPath, "utf8"), item.output, item.name);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const root = scratch("missing");
  try {
    const outputPath = join(root, "output");
    writeFileSync(outputPath, "");
    withEnv(
      {
        SHRIKE_CLI: join(root, "absent-cli"),
        GITHUB_OUTPUT: outputPath,
        GITHUB_STEP_SUMMARY: join(root, "summary"),
        GITHUB_EVENT_NAME: undefined,
        GITHUB_EVENT_PATH: undefined,
      },
      () => assert.equal(runPrune(root, "origin/main"), 4),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
