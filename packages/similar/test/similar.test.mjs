import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  analyzeSimilar,
  cacheKey,
  embed,
  readCache,
  SIMILAR_MODEL,
  SimilarUnavailableError,
  writeCache,
} from "../src/index.ts";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-similar-"));
  mkdirSync(join(root, "src"), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, path, content) {
  writeFileSync(join(root, path), content);
  return { path, contentHash: `sha256:${path.length}` };
}

const add = "export function add(a, b) {\n  return a + b;\n}\n";
const sum = "export function sum(x, y) {\n  return x + y;\n}\n";
const greet = "export function greet(name) {\n  return `hello ${name}`;\n}\n";

test("structurally similar functions become a candidate", async (t) => {
  const root = workspace(t);
  const files = [write(root, "src/a.ts", add), write(root, "src/b.ts", sum), write(root, "src/c.ts", greet)];
  const report = await analyzeSimilar(root, {
    files,
    symbols: [
      { key: "src/a.ts#add", name: "add", kind: "function", file: "src/a.ts", span: { start: 0, end: add.length } },
      { key: "src/b.ts#sum", name: "sum", kind: "function", file: "src/b.ts", span: { start: 0, end: sum.length } },
      { key: "src/c.ts#greet", name: "greet", kind: "function", file: "src/c.ts", span: { start: 0, end: greet.length } },
    ],
  }, { cacheDir: null });
  assert.equal(report.model, SIMILAR_MODEL);
  assert.equal(report.candidates.length, 1);
  assert.deepEqual([report.candidates[0].a, report.candidates[0].b], ["src/a.ts#add", "src/b.ts#sum"]);
  assert.match(report.candidates[0].disclaimer, /not proof/);
  assert.match(report.inputHash, /^sha256:[0-9a-f]{64}$/);
});

test("unrelated functions stay below the threshold", async (t) => {
  const root = workspace(t);
  const files = [write(root, "src/a.ts", add), write(root, "src/c.ts", greet)];
  const report = await analyzeSimilar(root, {
    files,
    symbols: [
      { key: "src/a.ts#add", name: "add", kind: "function", file: "src/a.ts", span: { start: 0, end: add.length } },
      { key: "src/c.ts#greet", name: "greet", kind: "function", file: "src/c.ts", span: { start: 0, end: greet.length } },
    ],
  }, { cacheDir: null });
  assert.equal(report.candidates.length, 0);
});

test("same input produces the same bytes", async (t) => {
  const root = workspace(t);
  const files = [write(root, "src/a.ts", add), write(root, "src/b.ts", sum)];
  const input = {
    files,
    symbols: [
      { key: "src/a.ts#add", name: "add", kind: "function", file: "src/a.ts", span: { start: 0, end: add.length } },
      { key: "src/b.ts#sum", name: "sum", kind: "function", file: "src/b.ts", span: { start: 0, end: sum.length } },
    ],
  };
  const first = await analyzeSimilar(root, input, { cacheDir: null });
  const second = await analyzeSimilar(root, input, { cacheDir: null });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.deepEqual(embed("return a + b"), embed("return x + y"));
});

test("an unavailable model reports similar_unavailable", async (t) => {
  const root = workspace(t);
  await assert.rejects(
    analyzeSimilar(root, { files: [], symbols: [] }, { model: "not-installed" }),
    (error) => error instanceof SimilarUnavailableError && error.code === "similar_unavailable",
  );
});

test("cached vectors are read back and validated", (t) => {
  const root = workspace(t);
  const cacheDir = join(root, ".shrike", "cache", "similar");
  const symbol = {
    key: "src/a.ts#add",
    name: "add",
    kind: "function",
    file: "src/a.ts",
    span: { start: 0, end: add.length },
  };
  const vector = [0.25, 0.5, 0.75];
  writeCache(cacheDir, SIMILAR_MODEL, "sha256:abc", symbol, vector);
  assert.deepEqual(readCache(cacheDir, SIMILAR_MODEL, "sha256:abc", symbol), vector);
  assert.equal(readCache(cacheDir, "other-model", "sha256:abc", symbol), null);
  assert.equal(readCache(cacheDir, SIMILAR_MODEL, "sha256:stale", symbol), null);
  const path = join(cacheDir, SIMILAR_MODEL, `${cacheKey(SIMILAR_MODEL, "sha256:abc", symbol)}.json`);
  writeFileSync(path, "{broken json\n");
  assert.equal(readCache(cacheDir, SIMILAR_MODEL, "sha256:abc", symbol), null);
});

test("a cached run matches an uncached run", async (t) => {
  const root = workspace(t);
  const files = [write(root, "src/a.ts", add), write(root, "src/b.ts", sum)];
  const input = {
    files,
    symbols: [
      { key: "src/a.ts#add", name: "add", kind: "function", file: "src/a.ts", span: { start: 0, end: add.length } },
      { key: "src/b.ts#sum", name: "sum", kind: "function", file: "src/b.ts", span: { start: 0, end: sum.length } },
    ],
  };
  const first = await analyzeSimilar(root, input, { cacheDir: null });
  const cached = await analyzeSimilar(root, input, { cacheDir: ".shrike/cache" });
  const again = await analyzeSimilar(root, input, { cacheDir: ".shrike/cache" });
  assert.deepEqual(cached, first);
  assert.deepEqual(again, first);
});
