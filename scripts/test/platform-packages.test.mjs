import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PLATFORM_PACKAGES } from "../../packages/cli/src/engine.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const version = "9.9.9";

test("every platform package, engine resolver, and release manifest agree", () => {
  const keys = Object.keys(PLATFORM_PACKAGES).sort();
  assert.deepEqual(keys, [
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
    "win32-x64",
  ]);
  assert.equal(PLATFORM_PACKAGES["win32-x64"], "getshrike-windows-x64");

  for (const key of keys) {
    const [os, cpu] = key.split("-");
    const path = join(root, "packages", "platform", key, "package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(manifest.name, PLATFORM_PACKAGES[key], `${key}: published package name`);
    assert.deepEqual(manifest.os, [os], `${key}: os`);
    assert.deepEqual(manifest.cpu, [cpu], `${key}: cpu`);
    assert.equal(manifest.version, JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version);
  }

  const directory = mkdtempSync(join(tmpdir(), "shrike-release-manifest-"));
  try {
    for (const name of [
      `getshrike-${version}.tgz`,
      "shrike-engine-linux-x64",
      "shrike-engine-linux-x64.sha256",
    ]) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, name), `${name}\n`);
    }
    const output = join(directory, "release-manifest.json");
    const result = spawnSync(
      process.execPath,
      [
        join(root, "scripts", "release-manifest.mjs"),
        "--version",
        version,
        "--dir",
        directory,
        "--out",
        output,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(readFileSync(output, "utf8"));
    assert.deepEqual(
      Object.keys(manifest.npm).sort(),
      ["getshrike", ...Object.values(PLATFORM_PACKAGES)].sort(),
      "the release manifest covers exactly the published packages",
    );
    for (const [name, published] of Object.entries(manifest.npm)) {
      assert.equal(published, version, `${name}: version`);
    }
    assert.equal(manifest.npm["getshrike-windows-x64"], version);
    assert.equal(manifest.artifacts.length, 3);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
