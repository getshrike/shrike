import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applySurfaceRemovals,
  envKeyRemoval,
  jsonKeyRemoval,
  plannedSurfaceSpans,
  surfaceRemovals,
} from "../src/surface-removal.ts";

function workspace(t, files) {
  const root = mkdtempSync(join(tmpdir(), "shrike-surface-removal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function candidate(kind, file, key, line = 1) {
  return {
    kind,
    file,
    key,
    line,
    lines: 1,
    detail: "fixture",
  };
}

test("jsonKeyRemoval deletes a first, middle, and last key", () => {
  const text = '{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n';
  for (const key of ["a", "b", "c"]) {
    const edits = jsonKeyRemoval(text, key);
    assert.ok(edits, `no edit for ${key}`);
    let output = text;
    for (const edit of [...edits].sort((left, right) => right.start - left.start)) {
      output = output.slice(0, edit.start) + output.slice(edit.end);
    }
    const parsed = JSON.parse(output);
    assert.deepEqual(Object.keys(parsed), ["a", "b", "c"].filter((name) => name !== key));
  }
});

test("jsonKeyRemoval removes a nested key and keeps the parent object", () => {
  const text = '{\n  "app": {\n    "title": "Hello",\n    "unused": "x"\n  }\n}\n';
  const edits = jsonKeyRemoval(text, "app.unused");
  assert.ok(edits);
  let output = text;
  for (const edit of [...edits].sort((left, right) => right.start - left.start)) {
    output = output.slice(0, edit.start) + output.slice(edit.end);
  }
  assert.deepEqual(JSON.parse(output), { app: { title: "Hello" } });
});

test("jsonKeyRemoval fails closed for inline JSON", () => {
  assert.equal(jsonKeyRemoval('{"a": 1, "b": 2}\n', "a"), null);
});

test("jsonKeyRemoval fails closed for an ambiguous dotted key", () => {
  const text = '{\n  "a.b": 1,\n  "a": {\n    "b": 2\n  }\n}\n';
  assert.equal(jsonKeyRemoval(text, "a.b"), null);
});

test("envKeyRemoval deletes only the matching declaration line", () => {
  const text = "USED=1\nUNUSED=2\n";
  const edit = envKeyRemoval(text, "UNUSED", 2);
  assert.ok(edit);
  assert.equal(text.slice(0, edit.start) + text.slice(edit.end), "USED=1\n");
  assert.equal(envKeyRemoval(text, "USED", 2), null);
});

test("surfaceRemovals applies two keys in one object without overlap", (t) => {
  const root = workspace(t, {
    "locales/en.json": '{\n  "a": "A",\n  "b": "B"\n}\n',
  });
  const report = {
    candidates: [
      candidate("unused-i18n-key", "locales/en.json", "a", 2),
      candidate("unused-i18n-key", "locales/en.json", "b", 3),
    ],
    blockers: [],
    summary: { env: 0, i18n: 2, config: 0, assets: 0, blockers: 0 },
  };
  const { removals, skipped } = surfaceRemovals(root, report);
  assert.deepEqual(skipped, []);
  assert.equal(removals.length, 2);
  const applied = applySurfaceRemovals(root, removals);
  assert.equal(applied.lines, 2);
  assert.deepEqual(JSON.parse(
    readFileSync(join(root, "locales/en.json"), "utf8"),
  ), {});
});

test("an asset referenced only by dead code stays advisory", (t) => {
  const root = workspace(t, {
    "public/dead.png": "dead asset\n",
    "public/unused.png": "unused asset\n",
  });
  const report = {
    candidates: [
      {
        ...candidate("unused-asset", "public/dead.png", "dead.png"),
        deadReferrers: ["src/dead.ts"],
      },
      candidate("unused-asset", "public/unused.png", "unused.png"),
    ],
    blockers: [],
    summary: { env: 0, i18n: 0, config: 0, assets: 2, blockers: 0 },
  };
  const { removals, skipped } = surfaceRemovals(root, report);
  assert.deepEqual(removals.map((removal) => removal.subject), ["public/unused.png"]);
  assert.deepEqual(skipped, ["public/dead.png"]);
});

test("a binary asset has no planned line span", (t) => {
  const root = workspace(t, {
    "public/logo.png": "PNG\u0000\u0001\u0002",
  });
  const report = {
    candidates: [candidate("unused-asset", "public/logo.png", "logo.png")],
    blockers: [],
    summary: { env: 0, i18n: 0, config: 0, assets: 1, blockers: 0 },
  };
  const { removals } = surfaceRemovals(root, report);
  assert.equal(removals[0]?.binary, true);
  assert.deepEqual(plannedSurfaceSpans(removals), []);
  const applied = applySurfaceRemovals(root, removals);
  assert.equal(applied.lines, 0);
  assert.deepEqual(applied.files, ["public/logo.png"]);
});
