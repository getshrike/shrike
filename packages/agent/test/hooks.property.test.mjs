import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { installClaudeHook, uninstallClaudeHook } from "../src/hooks/claude.ts";
import { installCursorHook, uninstallCursorHook } from "../src/hooks/cursor.ts";
import { installOpenCodeHook, uninstallOpenCodeHook } from "../src/hooks/opencode.ts";
import { HOOK_COMMAND, OPENCODE_PLUGIN_MARKER } from "../src/hooks/common.ts";

const CLAUDE = {
  name: "claude",
  path: ".claude/settings.json",
  install: installClaudeHook,
  uninstall: uninstallClaudeHook,
  events: ["hooks.Stop"],
  entry: (command) => ({ hooks: [{ type: "command", command, timeout: 60 }] }),
  managed: (entry) =>
    entry?.command?.includes?.("shrike hook run") ||
    entry?.hooks?.some?.((hook) => hook.command?.includes?.("shrike hook run")),
};

const CURSOR = {
  name: "cursor",
  path: ".cursor/hooks.json",
  install: installCursorHook,
  uninstall: uninstallCursorHook,
  events: ["hooks.afterFileEdit", "hooks.stop"],
  entry: (command) => ({ command, timeout: 60 }),
  managed: (entry) => entry?.command?.includes?.("shrike hook run"),
};

const OPENCODE = {
  name: "opencode",
  path: "opencode.json",
  pluginPath: ".opencode/plugins/shrike-hook.js",
  install: installOpenCodeHook,
  uninstall: uninstallOpenCodeHook,
  plugin: "./.opencode/plugins/shrike-hook.js",
};

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function write(root, path, content) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

function read(root, path) {
  return readFileSync(join(root, path), "utf8");
}

function scratch() {
  return mkdtempSync(join(tmpdir(), "shrike-hooks-property-"));
}

function pathAt(object, dotted) {
  return dotted.split(".").reduce((value, key) => value?.[key], object);
}

function setPath(object, dotted, value) {
  const keys = dotted.split(".");
  let cursor = object;
  for (const key of keys.slice(0, -1)) cursor = cursor[key] ??= {};
  cursor[keys.at(-1)] = value;
}

function entries(config, target) {
  return target.events.flatMap((event) => pathAt(config, event) ?? []);
}

function configVariants(target) {
  const variants = [{ name: "absent" }, { name: "empty-object", content: "{}\n" }];
  const unrelated = {};
  for (const event of target.events) {
    setPath(unrelated, event, [
      target.entry("echo keep"),
      target.entry(HOOK_COMMAND),
      target.entry("echo keep 2"),
    ]);
  }
  variants.push({
    name: "unrelated-hook-entries",
    content: json(unrelated),
    keeps: target.events.length * 2,
  });
  const stale = {};
  for (const event of target.events) {
    setPath(stale, event, [target.entry("old-shrike hook run --quiet --stale")]);
  }
  variants.push({ name: "stale-shrike-entry", content: json(stale) });
  return variants;
}

function assertInstalled(root, target) {
  const config = JSON.parse(read(root, target.path));
  for (const event of target.events) {
    const managed = (pathAt(config, event) ?? []).filter(target.managed);
    assert.equal(managed.length, 1, `${target.name}/${event}: exactly one managed entry`);
    assert.ok(JSON.stringify(managed[0]).includes(HOOK_COMMAND), `${target.name}/${event}: canonical command`);
  }
}

test("hook installers are idempotent, preserve unrelated entries, and uninstall exactly once", () => {
  for (const target of [CLAUDE, CURSOR]) {
    for (const variant of configVariants(target)) {
      const root = scratch();
      try {
        if (variant.content) write(root, target.path, variant.content);
        const first = target.install(root);
        assert.equal(first.changed, true, `${target.name}/${variant.name}: install changes`);
        assertInstalled(root, target);
        const afterFirst = read(root, target.path);
        if (variant.keeps) {
          const after = JSON.parse(afterFirst);
          const kept = entries(after, target).filter((entry) => !target.managed(entry));
          assert.equal(kept.length, variant.keeps, `${target.name}: unrelated entries preserved`);
          assert.ok(kept.every((entry) => JSON.stringify(entry).includes("echo keep")));
        }

        const second = target.install(root);
        assert.equal(second.changed, false, `${target.name}/${variant.name}: second install is unchanged`);
        assert.equal(read(root, target.path), afterFirst, `${target.name}/${variant.name}: bytes stable`);

        const removed = target.uninstall(root);
        assert.equal(removed.changed, true, `${target.name}/${variant.name}: uninstall changes`);
        const afterRemove = JSON.parse(read(root, target.path));
        assert.deepEqual(entries(afterRemove, target).filter(target.managed), []);
        if (variant.keeps) {
          assert.equal(entries(afterRemove, target).length, variant.keeps);
        }

        const removedAgain = target.uninstall(root);
        assert.equal(removedAgain.changed, false, `${target.name}/${variant.name}: second uninstall is unchanged`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

test("the OpenCode installer manages only its plugin registration and leaves other plugins", () => {
  const variants = [
    { name: "absent" },
    { name: "empty-object", content: "{}\n" },
    {
      name: "other-plugins",
      content: json({ theme: "dark", plugin: ["other-plugin", 42, "./local.js"] }),
      keeps: ["other-plugin", "./local.js"],
    },
  ];
  for (const variant of variants) {
    const root = scratch();
    try {
      if (variant.content) write(root, OPENCODE.path, variant.content);
      const first = OPENCODE.install(root);
      assert.equal(first.changed, true, `${variant.name}: install changes`);
      const config = JSON.parse(read(root, OPENCODE.path));
      assert.equal(config.plugin.filter((entry) => entry === OPENCODE.plugin).length, 1);
      assert.ok(read(root, OPENCODE.pluginPath).includes(OPENCODE_PLUGIN_MARKER));
      if (variant.keeps) {
        assert.deepEqual(config.plugin.filter((entry) => entry !== OPENCODE.plugin), variant.keeps);
        assert.equal(config.theme, "dark");
      }

      const second = OPENCODE.install(root);
      assert.equal(second.changed, false, `${variant.name}: second install is unchanged`);

      const removed = OPENCODE.uninstall(root);
      assert.equal(removed.changed, true, `${variant.name}: uninstall changes`);
      assert.equal(existsSync(join(root, OPENCODE.pluginPath)), false);
      const after = JSON.parse(read(root, OPENCODE.path));
      assert.equal((after.plugin ?? []).includes(OPENCODE.plugin), false);
      if (variant.keeps) {
        assert.deepEqual(after.plugin, variant.keeps);
        assert.equal(after.theme, "dark");
      }

      const removedAgain = OPENCODE.uninstall(root);
      assert.equal(removedAgain.changed, false, `${variant.name}: second uninstall is unchanged`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("hook installers refuse invalid or non-object configuration without writing", () => {
  const invalid = ["{ not json", "[]", '"text"', "null"];
  for (const target of [CLAUDE, CURSOR, OPENCODE]) {
    for (const content of invalid) {
      const root = scratch();
      try {
        const path = write(root, target.path, content);
        assert.throws(
          () => target.install(root),
          (error) => /refusing to overwrite/.test(String(error)),
          `${target.name}: rejected ${content}`,
        );
        assert.equal(readFileSync(path, "utf8"), content, `${target.name}: bytes unchanged`);
        assert.equal(existsSync(join(root, ".opencode/plugins/shrike-hook.js")), false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
});
