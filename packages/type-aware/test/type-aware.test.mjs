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
    compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, module: "NodeNext", moduleResolution: "NodeNext", target: "ES2022" },
    include: ["src/**/*.ts"],
  }));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function snapshot(files) {
  return { graphHash: "blake3:test", files: files.map((path) => ({ path })) };
}

test("interface implementation blocks a candidate", (t) => {
  const root = workspace(t, {
    "src/a.ts": [
      "export interface Shape { area(): number }",
      "export class Box implements Shape {",
      "  area() { return 1; }",
      "  unusedPrivate() { return 2; }",
      "}",
    ].join("\n"),
  });
  const report = analyzeTypeAware(root, snapshot(["src/a.ts"]), [
    { candidate: "src/a.ts#area", file: "src/a.ts", name: "area" },
    { candidate: "src/a.ts#unusedPrivate", file: "src/a.ts", name: "unusedPrivate" },
  ]);
  assert.equal(report.candidates.find((record) => record.candidate === "src/a.ts#area")?.status, "confirmed-live");
  assert.equal(report.candidates.find((record) => record.candidate === "src/a.ts#unusedPrivate")?.status, "confirmed-dead");
});

test("override and type-only references block a candidate", (t) => {
  const root = workspace(t, {
    "src/a.ts": [
      "class Base { greet() { return 1; } }",
      "export class Child extends Base { override greet() { return 2; } }",
      "export interface Options { value: number }",
      "export const options: Options = { value: 1 };",
    ].join("\n"),
  });
  const report = analyzeTypeAware(root, snapshot(["src/a.ts"]), [
    { candidate: "src/a.ts#greet", file: "src/a.ts", name: "greet" },
    { candidate: "src/a.ts#Options", file: "src/a.ts", name: "Options" },
  ]);
  assert.equal(report.candidates.find((record) => record.candidate === "src/a.ts#greet")?.status, "confirmed-live");
  assert.equal(report.candidates.find((record) => record.candidate === "src/a.ts#Options")?.status, "confirmed-live");
});

test("truly unused export is confirmed dead", (t) => {
  const root = workspace(t, {
    "src/a.ts": "export function unused() { return 1; }\n",
  });
  const report = analyzeTypeAware(root, snapshot(["src/a.ts"]), [
    { candidate: "src/a.ts#unused", file: "src/a.ts", name: "unused" },
  ]);
  assert.equal(report.candidates[0]?.status, "confirmed-dead");
});

test("compiler error is unknown, not dead", (t) => {
  const root = workspace(t, {
    "src/a.ts": "export const value: number = \"text\";\n",
  });
  const report = analyzeTypeAware(root, snapshot(["src/a.ts"]), [
    { candidate: "src/a.ts#value", file: "src/a.ts", name: "value" },
  ]);
  assert.equal(report.candidates[0]?.status, "unknown");
  assert.match(report.candidates[0]?.reason ?? "", /compiler-error/);
});

test("report is deterministic and cache-safe", (t) => {
  const root = workspace(t, {
    "src/a.ts": "export function unused() { return 1; }\n",
  });
  const input = [{ candidate: "src/a.ts#unused", file: "src/a.ts", name: "unused" }];
  const first = analyzeTypeAware(root, snapshot(["src/a.ts"]), input, { cacheDir: ".shrike/cache" });
  const second = analyzeTypeAware(root, snapshot(["src/a.ts"]), input, { cacheDir: ".shrike/cache" });
  assert.deepEqual(first, second);
  assert.match(first.programHash, /^sha256:[0-9a-f]{64}$/);
});

test("the program hash does not depend on the checkout directory", (t) => {
  const files = { "src/a.ts": "export function unused() { return 1; }\n" };
  const first = analyzeTypeAware(workspace(t, files), snapshot(["src/a.ts"]), [
    { candidate: "src/a.ts#unused", file: "src/a.ts", name: "unused" },
  ]);
  const second = analyzeTypeAware(workspace(t, files), snapshot(["src/a.ts"]), [
    { candidate: "src/a.ts#unused", file: "src/a.ts", name: "unused" },
  ]);
  assert.equal(first.programHash, second.programHash);
  assert.deepEqual(first.candidates, second.candidates);
});
