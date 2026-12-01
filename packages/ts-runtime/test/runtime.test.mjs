import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  TypeScriptUnavailableError,
  lazyTypeScript,
  typeScriptFrom,
} from "../src/index.ts";

function workspace(t, marker) {
  const root = mkdtempSync(join(tmpdir(), "shrike-ts-runtime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packageDirectory = join(root, "node_modules", "typescript");
  mkdirSync(packageDirectory, { recursive: true });
  writeFileSync(
    join(packageDirectory, "package.json"),
    JSON.stringify({ name: "typescript", version: "0.0.0", main: "index.js" }),
  );
  writeFileSync(
    join(packageDirectory, "index.js"),
    `module.exports = { marker: ${JSON.stringify(marker)} };`,
  );
  return root;
}

test("resolves the compiler from the analyzed project", (t) => {
  const root = workspace(t, "project-compiler");
  assert.equal(typeScriptFrom(root).marker, "project-compiler");
});

test("keeps one module per analyzed root", (t) => {
  const first = workspace(t, "first");
  const second = workspace(t, "second");
  assert.equal(typeScriptFrom(first).marker, "first");
  assert.equal(typeScriptFrom(second).marker, "second");
  assert.notEqual(typeScriptFrom(first), typeScriptFrom(second));
});

test("loads the compiler only on first property access", (t) => {
  const root = workspace(t, "lazy");
  let calls = 0;
  const compiler = lazyTypeScript(() => {
    calls += 1;
    return root;
  });
  assert.equal(calls, 0);
  assert.equal(compiler.marker, "lazy");
  assert.equal(compiler.marker, "lazy");
  assert.equal(calls, 1);
});

test("an unavailable compiler names the project root", () => {
  const error = new TypeScriptUnavailableError("/tmp/example", { cause: new Error("missing") });
  assert.equal(error.code, "typescript_unavailable");
  assert.match(error.message, /\/tmp\/example/);
  assert.equal(error.cause instanceof Error, true);
});
