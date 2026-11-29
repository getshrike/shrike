import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  checkPlugin,
  loadPlugin,
  validatePluginManifest,
} from "../src/index.ts";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-plugin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, path, value) {
  const full = join(root, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, value);
  return full;
}

test("a complete manifest validates", () => {
  const result = validatePluginManifest({
    name: "acme-entries",
    version: "1.2.3",
    description: "Acme entry adapters",
    capabilities: ["entries", "reporters"],
    entry: "./plugin.mjs",
  });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.manifest?.name, "acme-entries");
});

test("invalid manifests fail closed with specific diagnostics", () => {
  const result = validatePluginManifest({
    name: "Acme Entries",
    version: "latest",
    capabilities: ["entries", "entries", "telepathy"],
    extra: true,
  });
  assert.deepEqual(result.diagnostics.map((item) => item.code), [
    "plugin_unknown_key",
    "plugin_invalid_name",
    "plugin_invalid_version",
    "plugin_duplicate_capability",
    "plugin_invalid_capability",
  ]);
  assert.equal(result.manifest, undefined);
});

test("plugin-check validates paths but never executes the entry", (t) => {
  const root = workspace(t);
  write(root, "plugins/acme/plugin.mjs", [
    'import { writeFileSync } from "node:fs";',
    'writeFileSync(new URL("./executed", import.meta.url), "ran");',
    "export const entries = [{ glob: \"src/**/*.ts\" }];",
    "",
  ].join("\n"));
  write(root, "plugins/acme/plugin.json", JSON.stringify({
    name: "acme",
    version: "1.0.0",
    capabilities: ["entries"],
    entry: "./plugin.mjs",
  }));
  const result = checkPlugin(root, "plugins/acme/plugin.json");
  assert.equal(result.valid, true, JSON.stringify(result.diagnostics));
  assert.equal(existsSync(join(root, "plugins/acme/executed")), false);
});

test("missing and escaping entry paths are rejected", (t) => {
  const root = workspace(t);
  write(root, "plugin.json", JSON.stringify({
    name: "acme",
    version: "1.0.0",
    capabilities: ["entries"],
    entry: "../outside.mjs",
  }));
  const outside = checkPlugin(root, "plugin.json");
  assert.equal(outside.valid, false);
  assert.ok(outside.diagnostics.some((item) => item.code === "plugin_entry_outside_root"));

  write(root, "missing.json", JSON.stringify({
    name: "acme",
    version: "1.0.0",
    capabilities: ["entries"],
    entry: "./missing.mjs",
  }));
  const missing = checkPlugin(root, "missing.json");
  assert.equal(missing.valid, false);
  assert.ok(missing.diagnostics.some((item) => item.code === "plugin_entry_not_found"));
});

test("loading a valid plugin returns sorted, capability-scoped adapters", async (t) => {
  const root = workspace(t);
  write(root, "plugin.mjs", [
    "export const entries = [{ glob: \"src/z.ts\" }, { glob: \"src/a.ts\", framework: \"acme\" }];",
    "export const fileTypes = [\"acme\"];",
    "export const reporters = { acme: () => \"ok\" };",
    "",
  ].join("\n"));
  write(root, "plugin.json", JSON.stringify({
    name: "acme",
    version: "1.0.0",
    capabilities: ["entries", "reporters"],
    entry: "./plugin.mjs",
  }));
  const loaded = await loadPlugin(root, "plugin.json");
  assert.deepEqual(loaded.entries.map((item) => item.glob), ["src/a.ts", "src/z.ts"]);
  assert.deepEqual(loaded.fileTypes, []);
  assert.deepEqual(Object.keys(loaded.reporters), ["acme"]);
  assert.equal(loaded.reporters.acme?.({}), "ok");
});
