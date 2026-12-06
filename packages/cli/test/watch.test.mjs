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

test("watch applies the output-directory rule at every depth", (t) => {
  const root = workspace(t);
  // Mirrors `OUTPUT_DIRECTORIES` in crates/shrike-core/src/output.rs. A new
  // output name must be added here and in watch.ts together.
  const names = [
    "node_modules",
    ".git",
    ".next",
    "dist",
    "build",
    "out",
    "coverage",
    ".turbo",
    ".vercel",
    ".shrike",
  ];
  for (const [index, name] of names.entries()) {
    for (const withManifest of [false, true]) {
      const directory = join("packages", `case-${index}-${withManifest}`, name);
      mkdirSync(join(root, directory, "src"), { recursive: true });
      writeFileSync(join(root, directory, "src", "index.ts"), "export const value = 1;\n");
      if (withManifest) {
        writeFileSync(join(root, directory, "package.json"), "{}\n");
      }
      const expected = name === "coverage" && withManifest ? false : true;
      assert.equal(
        ignoredWatchPath(root, join(directory, "src", "index.ts")),
        expected,
        `${name} manifest=${withManifest}`,
      );
    }
  }

  // The report inside a coverage package is still a report; the package's own
  // sources are not.
  mkdirSync(join(root, "packages", "coverage", "coverage"), { recursive: true });
  writeFileSync(join(root, "packages", "coverage", "package.json"), "{}\n");
  assert.equal(ignoredWatchPath(root, join("packages", "coverage", "src", "index.ts")), false);
  assert.equal(
    ignoredWatchPath(root, join("packages", "coverage", "coverage", "report.js")),
    true,
  );

  // `target` is host-only output: discovery may scan it, but Cargo should not
  // wake the watcher.
  mkdirSync(join(root, "target", "debug"), { recursive: true });
  writeFileSync(join(root, "target", "debug", "build.ts"), "export const built = 1;\n");
  assert.equal(ignoredWatchPath(root, join("target", "debug", "build.ts")), true);
});
