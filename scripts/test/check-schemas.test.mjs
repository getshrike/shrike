import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts", "check-schemas.mjs");

function fixtureRoot(files) {
  const directory = mkdtempSync(join(tmpdir(), "shrike-schemas-"));
  mkdirSync(join(directory, "schemas"), { recursive: true });
  writeFileSync(
    join(directory, "schemas", "probe.schema.json"),
    `${JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "https://getshrike.dev/schemas/probe.schema.json",
      type: "object",
    })}\n`,
  );
  for (const [path, content] of Object.entries(files)) {
    const full = join(directory, "fixtures", path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return directory;
}

function run(directory) {
  return spawnSync(process.execPath, [script, "--root", directory], { encoding: "utf8" });
}

test("generated fixture caches are skipped at every depth", () => {
  const directory = fixtureRoot({
    "case/manifest.json": '{"ok":true}\n',
    "case/.shrike/cache/analysis.json": "{ not json\n",
    "nested/.shrike/deep/cache/entry.json": "[\n",
  });
  try {
    const result = run(directory);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1 fixture JSON files parse/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a broken checked-in fixture still fails", () => {
  const directory = fixtureRoot({
    "case/manifest.json": '{"ok":true}\n',
    "case/broken.json": "{ not json\n",
  });
  try {
    const result = run(directory);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /broken\.json: invalid JSON/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
