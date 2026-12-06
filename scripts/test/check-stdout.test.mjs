import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts", "check-stdout.mjs");

function layout(files) {
  const directory = mkdtempSync(join(tmpdir(), "shrike-stdout-"));
  for (const [path, content] of Object.entries(files)) {
    const full = join(directory, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return directory;
}

function run(directory) {
  return spawnSync(process.execPath, [script, "--root", directory], { encoding: "utf8" });
}

test("stdout writes are confined to the CLI and the two protocol entrypoints", () => {
  const directory = layout({
    "packages/cli/src/main.ts": "process.stdout.write('ok');\n",
    "packages/lsp/src/server.ts": "const output = options.output ?? process.stdout;\n",
    "packages/testkit/src/fake-engine.ts": "process.stdout.write('envelope');\n",
    "packages/core/src/a.ts": "export function a() { return 1; }\n",
    "packages/core/src/nested/b.tsx": "export const B = () => null;\n",
  });
  try {
    const result = run(directory);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /4 library sources avoid stdout/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a new stdout write in any other library source fails with its location", () => {
  const directory = layout({
    "packages/cli/src/main.ts": "process.stdout.write('ok');\n",
    "packages/core/src/clean.ts": "export const clean = 1;\n",
    "packages/core/src/nested/log.ts": "export function log() { console.log('x'); }\n",
    "packages/core/src/nested/info.tsx": "export const info = () => console.info('x');\n",
    "packages/core/src/write.ts": "process.stdout.write('x');\n",
  });
  try {
    const result = run(directory);
    assert.equal(result.status, 1, result.stdout);
    for (const path of [
      "packages/core/src/nested/log.ts:1",
      "packages/core/src/nested/info.tsx:1",
      "packages/core/src/write.ts:1",
    ]) {
      assert.match(result.stderr, new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
    assert.doesNotMatch(result.stderr, /clean\.ts/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
