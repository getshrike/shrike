import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  checkPlugin,
  loadPlugin,
  PluginLoadError,
  PLUGIN_CAPABILITIES,
  validatePluginManifest,
} from "../src/index.ts";

/**
 * A plugin is untrusted input. The validator must accept exactly the manifests
 * whose every field satisfies its documented rule, and `checkPlugin` must never
 * import the entry. These generated cases check acceptance, normalization,
 * path containment, and the adapter gates.
 */

function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-plugin-property-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, path, value) {
  const full = join(root, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, value);
  return full;
}

function validManifest(seed) {
  const random = generator(seed);
  const capabilities = PLUGIN_CAPABILITIES.filter(() => random() < 0.6);
  if (capabilities.length === 0) capabilities.push(PLUGIN_CAPABILITIES[Math.floor(random() * PLUGIN_CAPABILITIES.length)]);
  const patch = [];
  if (random() < 0.5) patch.push(`1.0.${seed % 5}-beta.${seed % 3}`);
  else patch.push(`${1 + (seed % 3)}.${seed % 7}.${seed % 11}`);
  return {
    name: `plugin-${seed}`,
    version: patch[0],
    ...(random() < 0.5 ? { description: `Plugin ${seed}` } : {}),
    capabilities,
    ...(random() < 0.5 ? { entry: "./plugin.mjs" } : {}),
  };
}

test("the validator accepts exactly its documented manifest shapes", () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const input = validManifest(seed);
    const result = validatePluginManifest(input);
    assert.deepEqual(result.diagnostics, [], `seed ${seed}: ${JSON.stringify(result.diagnostics)}`);
    assert.deepEqual(result.manifest, input, `seed ${seed}: normalization`);
    assert.deepEqual(validatePluginManifest(input), result, `seed ${seed}: deterministic`);
  }

  const invalid = [
    [{ ...validManifest(1), name: "-plugin" }, "name"],
    [{ ...validManifest(1), name: "Plugin" }, "name"],
    [{ ...validManifest(1), name: "plugin_name" }, "name"],
    [{ ...validManifest(1), name: "" }, "name"],
    [{ ...validManifest(1), version: "1" }, "version"],
    [{ ...validManifest(1), version: "v1.0.0" }, "version"],
    [{ ...validManifest(1), version: "latest" }, "version"],
    [{ ...validManifest(1), capabilities: [] }, "capabilities"],
    [{ ...validManifest(1), capabilities: "entries" }, "capabilities"],
    [{ ...validManifest(1), capabilities: ["entries", "entries"] }, "capabilities"],
    [{ ...validManifest(1), capabilities: ["telepathy"] }, "capabilities"],
    [{ ...validManifest(1), description: 42 }, "description"],
    [{ ...validManifest(1), entry: "" }, "entry"],
    [{ ...validManifest(1), entry: 42 }, "entry"],
    [{ ...validManifest(1), extra: true }, "extra"],
  ];
  for (const [input, path] of invalid) {
    const result = validatePluginManifest(input);
    assert.equal(result.manifest, undefined, JSON.stringify(input));
    assert.ok(result.diagnostics.length > 0);
    assert.ok(
      result.diagnostics.some((diagnostic) => diagnostic.path === path),
      `${JSON.stringify(input)}: no diagnostic for ${path}`,
    );
  }
});

test("checkPlugin validates containment and never imports the entry", (t) => {
  const root = workspace(t);
  write(root, "plugins/acme/plugin.mjs", [
    'import { writeFileSync } from "node:fs";',
    'writeFileSync(new URL("./executed", import.meta.url), "ran");',
    "export const entries = [{ glob: \"src/**/*.ts\" }];",
  ].join("\n"));

  const cases = [
    {
      manifest: { name: "acme", version: "1.0.0", capabilities: ["entries"], entry: "./plugin.mjs" },
      valid: true,
    },
    {
      manifest: { name: "acme", version: "1.0.0", capabilities: ["entries"], entry: "./missing.mjs" },
      diagnostic: "plugin_entry_not_found",
    },
    {
      manifest: { name: "acme", version: "1.0.0", capabilities: ["entries"], entry: "../../../outside.mjs" },
      diagnostic: "plugin_entry_outside_root",
    },
    {
      manifest: { name: "acme", version: "1.0.0", capabilities: ["entries"] },
      diagnostic: "plugin_entry_missing",
    },
    {
      manifest: { name: "Acme", version: "1.0.0", capabilities: ["entries"], entry: "./plugin.mjs" },
      diagnostic: "plugin_invalid_name",
    },
  ];
  for (const [index, item] of cases.entries()) {
    write(root, `plugins/acme/plugin-${index}.json`, JSON.stringify(item.manifest));
    const result = checkPlugin(root, `plugins/acme/plugin-${index}.json`);
    assert.equal(result.valid, item.valid === true, `case ${index}: ${JSON.stringify(result.diagnostics)}`);
    assert.equal(result.valid, result.diagnostics.length === 0, `case ${index}: valid iff clean`);
    if (item.diagnostic) {
      assert.ok(
        result.diagnostics.some((diagnostic) => diagnostic.code === item.diagnostic),
        `case ${index}: expected ${item.diagnostic}, got ${JSON.stringify(result.diagnostics)}`,
      );
    }
  }

  write(root, "plugins/acme/broken.json", "{broken\n");
  const broken = checkPlugin(root, "plugins/acme/broken.json");
  assert.equal(broken.valid, false);
  assert.equal(broken.diagnostics[0].code, "plugin_unreadable");

  assert.equal(checkPlugin(root, "../outside.json").diagnostics[0].code, "plugin_outside_root");
  assert.equal(existsSync(join(root, "plugins/acme/executed")), false, "checkPlugin must not execute the entry");
});

test("loadPlugin gates each adapter by capability and normalizes the result", async (t) => {
  const root = workspace(t);
  write(root, "plugin.mjs", [
    "export const entries = [{ glob: \"b\" }, { glob: \"a\", framework: \"x\" }, { glob: \"a\" }];",
    "export const fileTypes = [\"b\", \"a\", \"a\"];",
    "export const reporters = { z: () => \"\", a: () => \"\" };",
  ].join("\n"));
  write(root, "plugin.json", JSON.stringify({
    name: "acme",
    version: "1.0.0",
    capabilities: ["entries", "file-types", "reporters"],
    entry: "./plugin.mjs",
  }));
  const loaded = await loadPlugin(root, "plugin.json");
  assert.deepEqual(loaded.entries, [
    { glob: "a", framework: "x" },
    { glob: "a" },
    { glob: "b" },
  ]);
  assert.deepEqual(loaded.fileTypes, ["a", "b"]);
  assert.deepEqual(Object.keys(loaded.reporters), ["a", "z"]);

  write(root, "entries-only.json", JSON.stringify({
    name: "acme",
    version: "1.0.0",
    capabilities: ["entries"],
    entry: "./plugin.mjs",
  }));
  const entriesOnly = await loadPlugin(root, "entries-only.json");
  assert.equal(entriesOnly.entries.length, 3);
  assert.deepEqual(entriesOnly.fileTypes, []);
  assert.deepEqual(entriesOnly.reporters, {});

  for (const [name, source] of [
    ["bad-entries.mjs", "export const entries = \"nope\";"],
    ["bad-files.mjs", "export const fileTypes = [\"a\", \"\"];"],
    ["bad-reporters.mjs", "export const reporters = { a: 1 };"],
  ]) {
    write(root, name, source);
    const manifest = name.includes("entries")
      ? { capabilities: ["entries"] }
      : name.includes("files")
        ? { capabilities: ["file-types"] }
        : { capabilities: ["reporters"] };
    write(root, `${name}.json`, JSON.stringify({
      name: "acme",
      version: "1.0.0",
      ...manifest,
      entry: `./${name}`,
    }));
    await assert.rejects(
      loadPlugin(root, `${name}.json`),
      (error) => error instanceof PluginLoadError,
      name,
    );
  }

  write(root, "invalid.json", JSON.stringify({ name: "Acme", version: "1.0.0", capabilities: ["entries"] }));
  await assert.rejects(loadPlugin(root, "invalid.json"), /invalid plugin manifest/);
});
