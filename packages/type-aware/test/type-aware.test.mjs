import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { analyzeTypeAware } from "../src/index.ts";

function workspace(t, files) {
  const root = mkdtempSync(join(tmpdir(), "shrike-type-aware-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      module: "NodeNext",
      moduleResolution: "NodeNext",
      target: "ES2022",
      jsx: "preserve",
    },
    include: ["src/**/*.ts", "src/**/*.tsx"],
  }));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function snapshot(files) {
  return { graphHash: "blake3:test", files: files.map((path) => ({ path })) };
}

test("interface implementation blocks a candidate", async (t) => {
  const root = workspace(t, {
    "src/a.ts": [
      "export interface Shape { area(): number }",
      "export class Box implements Shape {",
      "  area() { return 1; }",
      "  unusedPrivate() { return 2; }",
      "}",
    ].join("\n"),
  });
  const report = await analyzeTypeAware(root, snapshot(["src/a.ts"]), [
    { candidate: "src/a.ts#area", file: "src/a.ts", name: "area" },
    { candidate: "src/a.ts#unusedPrivate", file: "src/a.ts", name: "unusedPrivate" },
  ]);
  assert.equal(report.candidates.find((record) => record.candidate === "src/a.ts#area")?.status, "confirmed-live");
  assert.equal(report.candidates.find((record) => record.candidate === "src/a.ts#unusedPrivate")?.status, "confirmed-dead");
});

test("an interface implemented in another module keeps its method live", async (t) => {
  const root = workspace(t, {
    "src/shape.ts": "export interface Shape { area(): number }\n",
    "src/box.ts": [
      "import type { Shape } from \"./shape.js\";",
      "export class Box implements Shape {",
      "  area() { return 1; }",
      "}",
    ].join("\n"),
  });
  const report = await analyzeTypeAware(root, snapshot(["src/shape.ts", "src/box.ts"]), [
    { candidate: "src/box.ts#area", file: "src/box.ts", name: "area" },
  ]);
  assert.equal(report.candidates[0]?.status, "confirmed-live");
});

test("override and type-only references block a candidate", async (t) => {
  const root = workspace(t, {
    "src/a.ts": [
      "class Base { greet() { return 1; } }",
      "export class Child extends Base { override greet() { return 2; } }",
      "export interface Options { value: number }",
      "export const options: Options = { value: 1 };",
    ].join("\n"),
  });
  const report = await analyzeTypeAware(root, snapshot(["src/a.ts"]), [
    { candidate: "src/a.ts#greet", file: "src/a.ts", name: "greet" },
    { candidate: "src/a.ts#Options", file: "src/a.ts", name: "Options" },
  ]);
  const records = new Map(report.candidates.map((record) => [record.candidate, record]));
  assert.equal(records.get("src/a.ts#greet")?.status, "confirmed-live");
  assert.equal(records.get("src/a.ts#greet")?.reason, "override");
  assert.equal(records.get("src/a.ts#Options")?.status, "confirmed-live");
  assert.equal(records.get("src/a.ts#Options")?.reason, "type-only reference");
});

test("truly unused export is confirmed dead", async (t) => {
  const root = workspace(t, {
    "src/a.ts": "export function unused() { return 1; }\n",
  });
  const report = await analyzeTypeAware(root, snapshot(["src/a.ts"]), [
    { candidate: "src/a.ts#unused", file: "src/a.ts", name: "unused" },
  ]);
  assert.equal(report.candidates[0]?.status, "confirmed-dead");
});

test("a same-named identifier in another module is not a reference", async (t) => {
  const root = workspace(t, {
    "src/a.ts": "export function unused() { return 1; }\n",
    "src/b.ts": [
      "function unused() { return 2; }",
      "export const value = unused();",
    ].join("\n"),
  });
  const report = await analyzeTypeAware(root, snapshot(["src/a.ts", "src/b.ts"]), [
    { candidate: "src/a.ts#unused", file: "src/a.ts", name: "unused" },
    { candidate: "src/b.ts#unused", file: "src/b.ts", name: "unused" },
  ]);
  const records = new Map(report.candidates.map((record) => [record.candidate, record]));
  assert.equal(records.get("src/a.ts#unused")?.status, "confirmed-dead");
  assert.equal(records.get("src/b.ts#unused")?.status, "confirmed-live");
});

test("a same-named property on an unrelated type is not a reference", async (t) => {
  const root = workspace(t, {
    "src/a.ts": "export class Invoice { total() { return 1; } }\n",
    "src/b.ts": [
      "export class Receipt { total() { return 2; } }",
      "export const receipt = new Receipt();",
      "receipt.total();",
    ].join("\n"),
  });
  const report = await analyzeTypeAware(root, snapshot(["src/a.ts", "src/b.ts"]), [
    { candidate: "src/a.ts#total", file: "src/a.ts", name: "total" },
    { candidate: "src/b.ts#total", file: "src/b.ts", name: "total" },
  ]);
  const records = new Map(report.candidates.map((record) => [record.candidate, record]));
  assert.equal(records.get("src/a.ts#total")?.status, "confirmed-dead");
  assert.equal(records.get("src/b.ts#total")?.status, "confirmed-live");
});

test("a renamed JSX import keeps a component live", async (t) => {
  const root = workspace(t, {
    "src/card.tsx": "export function Card() { return null; }\n",
    "src/page.tsx": [
      "import { Card as Panel } from \"./card.js\";",
      "export function Page() { return <Panel />; }",
    ].join("\n"),
  });
  const report = await analyzeTypeAware(root, snapshot(["src/card.tsx", "src/page.tsx"]), [
    { candidate: "src/card.tsx#Card", file: "src/card.tsx", name: "Card" },
  ]);
  assert.equal(report.candidates[0]?.status, "confirmed-live");
});

test("compiler error is unknown, not dead", async (t) => {
  const root = workspace(t, {
    "src/a.ts": "export const value: number = \"text\";\n",
  });
  const report = await analyzeTypeAware(root, snapshot(["src/a.ts"]), [
    { candidate: "src/a.ts#value", file: "src/a.ts", name: "value" },
  ]);
  assert.equal(report.candidates[0]?.status, "unknown");
  assert.match(report.candidates[0]?.reason ?? "", /compiler-error/);
});

test("a symbol at an invalid declaration offset is unknown, not dead", async (t) => {
  const root = workspace(t, {
    "src/a.ts": "export function unused() { return 1; }\n",
  });
  const report = await analyzeTypeAware(root, snapshot(["src/a.ts"]), [
    // Past the end of the file: the oracle cannot bind a declaration, so it
    // must not claim the symbol is unreferenced.
    { candidate: "src/a.ts#unused", file: "src/a.ts", name: "unused", byteOffset: 10_000 },
  ]);
  assert.equal(report.candidates[0]?.status, "unknown");
  assert.match(report.candidates[0]?.reason ?? "", /declaration-not-found/);
});

test("report is deterministic and cache-safe", async (t) => {
  const root = workspace(t, {
    "src/a.ts": "export function unused() { return 1; }\n",
  });
  const input = [{ candidate: "src/a.ts#unused", file: "src/a.ts", name: "unused" }];
  const first = await analyzeTypeAware(root, snapshot(["src/a.ts"]), input, { cacheDir: ".shrike/cache" });
  const second = await analyzeTypeAware(root, snapshot(["src/a.ts"]), input, { cacheDir: ".shrike/cache" });
  assert.deepEqual(first, second);
  assert.match(first.programHash, /^sha256:[0-9a-f]{64}$/);
});

test("the program hash does not depend on the checkout directory", async (t) => {
  const files = { "src/a.ts": "export function unused() { return 1; }\n" };
  const first = await analyzeTypeAware(workspace(t, files), snapshot(["src/a.ts"]), [
    { candidate: "src/a.ts#unused", file: "src/a.ts", name: "unused" },
  ]);
  const second = await analyzeTypeAware(workspace(t, files), snapshot(["src/a.ts"]), [
    { candidate: "src/a.ts#unused", file: "src/a.ts", name: "unused" },
  ]);
  assert.equal(first.programHash, second.programHash);
  assert.deepEqual(first.candidates, second.candidates);
});
