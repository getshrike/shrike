import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts", "wait-for-npm.mjs");

function npmStub(body) {
  const directory = mkdtempSync(join(tmpdir(), "shrike-wait-npm-"));
  const path = join(directory, "npm");
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
  return { directory, path };
}

function run(npmPath, extra = {}) {
  return spawnSync(
    process.execPath,
    [script, "--package", "getshrike", "--version", "1.2.3", "--delay", "0", "--npm", npmPath],
    { encoding: "utf8", env: { ...process.env, ...extra } },
  );
}

test("the wait succeeds on the first visible version", () => {
  const stub = npmStub("process.exit(0);");
  try {
    const result = run(stub.path);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /visible after 1 attempt/);
  } finally {
    rmSync(stub.directory, { recursive: true, force: true });
  }
});

test("the wait retries until propagation completes", () => {
  const stub = npmStub(
    [
      'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
      "const path = process.env.FAKE_COUNTER;",
      "const count = existsSync(path) ? Number(readFileSync(path, 'utf8')) : 0;",
      "writeFileSync(path, String(count + 1));",
      "process.exit(count < 2 ? 1 : 0);",
    ].join("\n"),
  );
  try {
    const counter = join(stub.directory, "counter");
    const result = run(stub.path, { FAKE_COUNTER: counter });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /visible after 3 attempt/);
    assert.equal(readFileSync(counter, "utf8"), "3");
  } finally {
    rmSync(stub.directory, { recursive: true, force: true });
  }
});

test("the wait fails closed after the last attempt and for a missing npm", () => {
  const stub = npmStub("process.exit(1);");
  try {
    const result = spawnSync(
      process.execPath,
      [
        script,
        "--package",
        "getshrike",
        "--version",
        "1.2.3",
        "--attempts",
        "3",
        "--delay",
        "0",
        "--npm",
        stub.path,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /did not reach the registry within 3 attempt/);

    const missing = spawnSync(
      process.execPath,
      [
        script,
        "--package",
        "getshrike",
        "--version",
        "1.2.3",
        "--attempts",
        "2",
        "--delay",
        "0",
        "--npm",
        join(stub.directory, "absent-npm"),
      ],
      { encoding: "utf8" },
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /did not reach the registry within 2 attempt/);
  } finally {
    rmSync(stub.directory, { recursive: true, force: true });
  }
});
