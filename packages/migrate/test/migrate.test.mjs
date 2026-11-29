import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  diffConfig,
  discoverSources,
  mergeSources,
  migrate,
  parseJsonc,
  renderConfig,
} from "../src/index.ts";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-migrate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("JSONC accepts comments and trailing commas without touching strings", () => {
  const parsed = parseJsonc(`{
    // comment
    "ignore": ["a,}", "b//c"],
    /* block */
    "entry": "src/index.ts",
  }`);
  assert.deepEqual(parsed, { ignore: ["a,}", "b//c"], entry: "src/index.ts" });
});

test("each supported source maps to a conservative patch", (t) => {
  const root = workspace(t);
  writeFileSync(join(root, "knip.jsonc"), `{
    "entry": ["src/index.ts"],
    "project": ["src/**/*.ts"],
    "ignore": ["dist/**"],
    "ignoreDependencies": ["left-pad"],
    // not mapped
    "workspaces": { "packages/*": {} },
  }`);
  writeFileSync(join(root, ".jscpd.json"), JSON.stringify({ minLines: 7, minTokens: 80, threshold: 5 }));
  writeFileSync(join(root, ".ts-prunerc"), JSON.stringify({ tsconfig: "tsconfig.app.json", ignore: ["legacy/**"] }));
  writeFileSync(join(root, ".depcheckrc"), JSON.stringify({ ignores: ["eslint"], ignorePatterns: ["scripts/**"] }));
  writeFileSync(join(root, ".unimportedrc.json"), JSON.stringify({ entry: ["src/main.ts"], ignoreUnused: ["src/generated/**"] }));

  const result = migrate(root);
  assert.deepEqual(result.sources.map((source) => source.name), [
    "knip", "jscpd", "ts-prune", "depcheck", "unimported",
  ]);
  assert.deepEqual(result.config, {
    include: ["src/**/*.ts"],
    ignore: ["dist/**", "legacy/**", "scripts/**", "src/generated/**"],
    tsconfig: "tsconfig.app.json",
    ignoreDependencies: ["eslint", "left-pad"],
    publicApi: ["src/index.ts", "src/main.ts"],
    analysis: { duplication: { minLines: 7, minTokens: 80 } },
  });
  assert.ok(result.notes.some((note) => note.includes("knip: knip workspaces")));
  assert.ok(result.notes.some((note) => note.includes("jscpd: jscpd threshold")));
});

test("merge keeps the first scalar and records the conflict", () => {
  const result = mergeSources([
    { name: "knip", path: "knip.json", config: { tsconfig: "a.json" }, notes: [] },
    { name: "ts-prune", path: ".ts-prunerc", config: { tsconfig: "b.json" }, notes: [] },
  ]);
  assert.equal(result.config.tsconfig, "a.json");
  assert.ok(result.notes.some((note) => note.includes("conflicts with a.json")));
});

test("generated config is deterministic and reviewable", () => {
  const patch = {
    ignore: ["dist/**"],
    ignoreDependencies: ["left-pad"],
    analysis: { duplication: { minLines: 5 } },
  };
  const first = renderConfig(patch);
  const second = renderConfig(patch);
  assert.equal(first, second);
  assert.match(first, /import type \{ ShrikeConfig \} from "getshrike\/config";/);
  assert.match(first, /"minLines": 5/);
  assert.match(first, /export default config;/);
});

test("diff shows only the changed middle", () => {
  const before = "line 1\nline 2\nline 3\n";
  const after = "line 1\nline 2 changed\nline 3\n";
  const diff = diffConfig(before, after);
  assert.match(diff, /^--- shrike\.config\.ts/m);
  assert.match(diff, /^-line 2$/m);
  assert.match(diff, /^\+line 2 changed$/m);
  assert.ok(!diff.includes("-line 1"));
  assert.equal(diffConfig(null, "a\n"), "--- /dev/null\n+++ shrike.config.ts\n@@\n+a\n");
});

test("discovery is empty when no configs exist", (t) => {
  const root = workspace(t);
  assert.deepEqual(discoverSources(root), []);
  assert.deepEqual(migrate(root), { sources: [], config: {}, notes: [] });
});
