import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONFIG,
  engineConfig,
  loadConfig,
  mergeConfig,
  validateComponentProps,
} from "../src/config.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = join(root, "packages", "cli", "src", "main.ts");
const engine = process.env.SHRIKE_ENGINE ?? join(root, "target", "debug", "shrike-engine");
const hasEngine = existsSync(engine);

function scratch(t, name) {
  const directory = mkdtempSync(join(tmpdir(), `shrike-config-${name}-`));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function write(directory, path, content) {
  const full = join(directory, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function run(directory, args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, SHRIKE_ENGINE: engine, ...env },
  });
}

function componentFiles() {
  return {
    "package.json": JSON.stringify({
      name: "component-props-cli",
      private: true,
      type: "module",
      main: "src/index.tsx",
      dependencies: { react: "^19.0.0" },
    }),
    "src/Card.tsx": [
      "export function Card({",
      "  title,",
      "  className,",
      "  \"aria-label\": ariaLabel,",
      "  flag,",
      "  emptyMessage = \"none\",",
      "}: {",
      "  title: string;",
      "  className?: string;",
      "  \"aria-label\"?: string;",
      "  flag?: boolean;",
      "  emptyMessage?: string;",
      "}) {",
      "  return <p className={className} aria-label={ariaLabel}>{title}{flag ? emptyMessage : \"\"}</p>;",
      "}",
      "",
      "export function Row({ title, \"aria-describedby\": describedBy, open }: { title: string; \"aria-describedby\"?: string; open?: boolean }) {",
      "  return <div aria-describedby={describedBy}>{title}{open ? \"!\" : \"\"}</div>;",
      "}",
      "",
    ].join("\n"),
    "src/index.tsx": [
      'import { Card, Row } from "./Card";',
      'export const app = <><Card title="x" /><Row title="y" /></>;',
      "",
    ].join("\n"),
  };
}

function scanDiagnosticCodes(directory, config) {
  if (config !== undefined) {
    write(directory, "shrike.config.json", JSON.stringify(config, null, 2));
  }
  const result = run(directory, ["scan", "--json"]);
  assert.ok(result.status === 0 || result.status === 1, result.stderr);
  assert.doesNotThrow(() => JSON.parse(result.stdout));
  const parsed = JSON.parse(result.stdout);
  const diagnostics = parsed.snapshot?.diagnostics ?? [];
  return {
    codes: diagnostics.map((item) => item.code),
    messages: diagnostics.map((item) => item.message),
    parsed,
  };
}

test("componentProps defaults are backward compatible and merge per field", () => {
  assert.deepEqual(DEFAULT_CONFIG.componentProps, {
    extensionProps: [],
    defaultedAdvisory: false,
  });
  assert.deepEqual(
    mergeConfig({ componentProps: { extensionProps: ["className"] } }).componentProps,
    { extensionProps: ["className"], defaultedAdvisory: false },
  );
  assert.deepEqual(
    mergeConfig({ componentProps: { defaultedAdvisory: true } }).componentProps,
    { extensionProps: [], defaultedAdvisory: true },
  );
  assert.deepEqual(
    mergeConfig({
      componentProps: {
        extensionProps: ["className", "aria-*", "Card:flag"],
        defaultedAdvisory: true,
      },
    }).componentProps,
    {
      extensionProps: ["className", "aria-*", "Card:flag"],
      defaultedAdvisory: true,
    },
  );
  assert.deepEqual(engineConfig(DEFAULT_CONFIG).componentProps, {
    extensionProps: [],
    defaultedAdvisory: false,
  });
});

test("loadConfig merges JSON and executable componentProps with defaults", async (t) => {
  const jsonRoot = scratch(t, "json");
  write(
    jsonRoot,
    "shrike.config.json",
    JSON.stringify({ componentProps: { extensionProps: ["className", "Card:aria-*"] } }),
  );
  assert.deepEqual((await loadConfig(jsonRoot)).componentProps, {
    extensionProps: ["className", "Card:aria-*"],
    defaultedAdvisory: false,
  });

  const executableRoot = scratch(t, "executable");
  write(
    executableRoot,
    "shrike.config.mjs",
    "export default { componentProps: { defaultedAdvisory: true } };\n",
  );
  assert.deepEqual((await loadConfig(executableRoot)).componentProps, {
    extensionProps: [],
    defaultedAdvisory: true,
  });
});

test("invalid extension prop patterns fail config validation", async (t) => {
  for (const pattern of ["", "aria *", "aria-**", "Card:*foo*"]) {
    assert.throws(
      () => validateComponentProps({
        ...DEFAULT_CONFIG,
        componentProps: { extensionProps: [pattern], defaultedAdvisory: false },
      }),
      /extensionProps/,
      pattern,
    );
  }
  assert.doesNotThrow(() => validateComponentProps({
    ...DEFAULT_CONFIG,
    componentProps: { extensionProps: ["className", "aria-*", "Card:data-*"], defaultedAdvisory: false },
  }));

  const directory = scratch(t, "invalid");
  write(
    directory,
    "shrike.config.json",
    JSON.stringify({ componentProps: { extensionProps: ["aria-**"] } }),
  );
  await assert.rejects(() => loadConfig(directory), /at most one wildcard/);

  const result = spawnSync(process.execPath, [cli, "scan", "--json"], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, SHRIKE_ENGINE: join(directory, "missing-engine") },
  });
  assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /at most one wildcard/);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /engine-unavailable|was not found/);
});

test("component prop diagnostics honor extensionProps and defaultedAdvisory", { skip: !hasEngine }, (t) => {
  const directory = scratch(t, "props");
  for (const [path, content] of Object.entries(componentFiles())) write(directory, path, content);

  const defaults = scanDiagnosticCodes(directory);
  assert.equal(defaults.codes.filter((code) => code === "absent_component_prop").length, 5, defaults.messages.join("\n"));
  assert.ok(defaults.messages.some((message) => message.includes("`className`")));
  assert.ok(!defaults.codes.includes("defaulted_component_prop_unused"));

  const configured = scanDiagnosticCodes(directory, {
    componentProps: {
      extensionProps: ["className", "aria-*", "Card:flag"],
      defaultedAdvisory: false,
    },
  });
  assert.equal(configured.codes.filter((code) => code === "absent_component_prop").length, 1, configured.messages.join("\n"));
  assert.ok(configured.messages.some((message) => message.includes("Row") && message.includes("`open`")));
  assert.ok(!configured.messages.some((message) => message.includes("`className`") || message.includes("`aria-label`") || message.includes("`aria-describedby`") || message.includes("`flag`")));
  assert.ok(!configured.codes.includes("defaulted_component_prop_unused"));

  const advisory = scanDiagnosticCodes(directory, {
    componentProps: {
      extensionProps: ["className", "aria-*", "Card:flag"],
      defaultedAdvisory: true,
    },
  });
  assert.equal(advisory.codes.filter((code) => code === "absent_component_prop").length, 1);
  assert.equal(advisory.codes.filter((code) => code === "defaulted_component_prop_unused").length, 1);
  assert.ok(advisory.messages.some((message) => message.includes("`emptyMessage`")));
  assert.ok((advisory.parsed.candidates ?? []).every((candidate) => !String(candidate.symbol).includes("emptyMessage")));
});
