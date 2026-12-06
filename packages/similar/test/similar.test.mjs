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

test("2,000 functions are bounded by LSH banding, not all pairs", { timeout: 30_000 }, async (t) => {
  const root = workspace(t);
  const templates = [
    "a = b + 1;",
    "if (a) { b = 1; } else { b = 2; }",
    "for (const x of a) { b += x; }",
    "while (a > b) { a -= 1; }",
    "switch (a) { case 1: b = 2; break; default: b = 3; }",
    "try { b = a(); } catch (error) { b = error; }",
    "b = a.map((x) => x + 1);",
    "b = { x: a, y: [1, 2, 3] };",
    "if (a && b) { a(); } else if (a || b) { b(); }",
    "b = a ? b : a;",
    "do { a -= 1; } while (a > 0);",
    "b = `${a}-${b}`;",
    "for (let i = 0; i < a; i += 1) { b = i; }",
    "b = new Map([[a, b]]);",
    "b = a.filter(Boolean).length;",
    "if (!a) { return b; }",
    'b = [a, b].join("-");',
    "b = a instanceof Map ? 1 : 0;",
    'b = typeof a === "string" ? a : String(a);',
    "b = a ?? b;",
  ];
  const choose = (seed) => {
    const indices = templates.map((_, index) => index);
    let state = seed >>> 0;
    for (let index = indices.length - 1; index > 0; index -= 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const swap = state % (index + 1);
      [indices[index], indices[swap]] = [indices[swap], indices[index]];
    }
    return indices.slice(0, 6);
  };
  const chunks = [];
  const symbols = [];
  let offset = 0;
  for (let index = 0; index < 2_000; index += 1) {
    const lines = choose(index + 1).map((choice) => `  ${templates[choice]}`);
    const body = `export function f${index}(a, b) {\n${lines.join("\n")}\n  return a;\n}\n`;
    symbols.push({
      key: `src/many.ts#f${index}`,
      name: `f${index}`,
      kind: "function",
      file: "src/many.ts",
      span: { start: offset, end: offset + body.length },
    });
    chunks.push(body);
    offset += body.length;
  }
  const files = [write(root, "src/many.ts", chunks.join(""))];
  const started = process.hrtime.bigint();
  const report = await analyzeSimilar(root, { files, symbols }, {
    cacheDir: null,
    threshold: 0.9,
    maxCandidates: 20,
  });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
  assert.equal(
    report.diagnostics.some((diagnostic) => diagnostic.message.startsWith("pair generation stopped")),
    false,
    "all-pairs generation would hit the truncation cap; LSH banding must not",
  );
  assert.ok(report.candidates.length <= 20);
  assert.ok(elapsedMs < 10_000, `2,000 functions took ${Math.round(elapsedMs)}ms`);
});

test("the structural embedding ignores comments, whitespace, names, and literal text", () => {
  const base = 'export function label(value) { return "label: " + value; }';
  const equivalents = [
    'export function label(value){return "label: "+value;}',
    '/** Labels a value. */\nexport function label(value) {\n  // the prefix\n  return "label: " + value;\n}',
    'export function label(input) { return "label: " + input; }',
    'export function label(value) { return "different: " + value; }',
  ];
  for (const variant of equivalents) {
    assert.deepEqual(embed(variant), embed(base), variant);
  }

  const structural = [
    'export function label(value) { const text = "label: " + value; return text; }',
    'export function label(value) { if (value) { return "label: " + value; } return value; }',
    'export function label(value) { return "label: " + value + 1; }',
    'export function label(value) { for (;;) { return "label: " + value; } }',
  ];
  for (const variant of structural) {
    assert.notDeepEqual(embed(variant), embed(base), variant);
  }
});
