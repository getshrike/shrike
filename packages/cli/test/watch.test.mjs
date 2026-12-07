import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ignoredWatchPath, watchRepository } from "../src/watch.ts";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-watch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function waitFor(predicate, label, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const value = predicate();
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timed out waiting for ${label}`));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

test("watchRepository debounces and reports sorted repository-relative paths", async (t) => {
  const root = workspace(t);
  const batches = [];
  const handle = watchRepository(root, {
    debounceMs: 20,
    onChange: (paths) => batches.push(paths),
  });
  t.after(() => handle.close());

  await new Promise((resolve) => setTimeout(resolve, 30));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "b.ts"), "export const b = 1;\n");
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");

  const batch = await waitFor(() => batches.find((paths) => paths.includes("src/a.ts")), "a change batch");
  assert.deepEqual([...batch].sort(), batch);
  assert.ok(batch.every((path) => !path.startsWith("/")), "paths must be repository-relative");
});

test("watchRepository ignores cache and dependency directories", async (t) => {
  const root = workspace(t);
  const batches = [];
  const handle = watchRepository(root, {
    debounceMs: 20,
    onChange: (paths) => batches.push(paths),
  });
  t.after(() => handle.close());

  await new Promise((resolve) => setTimeout(resolve, 30));
  mkdirSync(join(root, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(root, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
  mkdirSync(join(root, ".shrike"), { recursive: true });
  writeFileSync(join(root, ".shrike", "cache.bin"), "cache\n");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "live.ts"), "export const live = 1;\n");

  const batch = await waitFor(() => batches.find((paths) => paths.includes("src/live.ts")), "live change");
  assert.ok(!batch.some((path) => path.includes("node_modules") || path.includes(".shrike")));
});

test("closing the watcher stops callbacks", async (t) => {
  const root = workspace(t);
  let calls = 0;
  const handle = watchRepository(root, {
    debounceMs: 10,
    onChange: () => {
      calls += 1;
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  handle.close();
  writeFileSync(join(root, "late.ts"), "export const late = 1;\n");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls, 0);
});

test("watch reports a coverage package but not a coverage report", (t) => {
  const root = workspace(t);
  mkdirSync(join(root, "packages", "coverage", "src"), { recursive: true });
  writeFileSync(join(root, "packages", "coverage", "package.json"), "{}\n");
  mkdirSync(join(root, "packages", "web", "coverage"), { recursive: true });

  assert.equal(ignoredWatchPath(root, join("packages", "coverage", "src", "index.ts")), false);
  assert.equal(ignoredWatchPath(root, join("packages", "web", "coverage", "report.js")), true);
  assert.equal(ignoredWatchPath(root, join("node_modules", "left-pad", "index.js")), true);
});
