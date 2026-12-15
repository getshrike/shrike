import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";

import {
  advisoryAnalysisEnabled,
  analyzeAdvisories,
  collectAdvisories,
} from "../src/advisories.ts";
import { mergeConfig } from "../src/config.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const importsFixture = join(repoRoot, "fixtures", "advisories", "imports");

function workspace(t, files) {
  const root = mkdtempSync(join(tmpdir(), "shrike-advisories-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFiles(root, files);
  return root;
}

function writeFiles(root, files) {
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function snapshotFor(files, options = {}) {
  const paths = Object.keys(files).filter((path) => /\.(?:[cm]?[tj]sx?)$/u.test(path));
  const unused = new Set(options.unused ?? []);
  const files0 = paths.map((path) => ({
    path,
    contentHash: "blake3:fixture",
    moduleKind: path.endsWith(".tsx") ? "tsx" : "ts",
    parseStatus: "ok",
    generated: false,
    publicApi: false,
    package: "fixture",
    lines: contentLines(files[path] ?? ""),
  }));
  const live = [];
  for (const path of paths) {
    if (unused.has(path)) continue;
    live.push(`${path}#__module__`);
  }
  return {
    files: files0,
    symbols: [],
    modules: [],
    entries: [],
    edges: [],
    sccs: [],
    live,
    candidates: [],
    unusedFiles: [...unused],
    diagnostics: [],
  };
}

function contentLines(text) {
  return Math.max(1, text.replace(/\n$/u, "").split("\n").length);
}

function configFor(overrides) {
  return mergeConfig({ analysis: overrides });
}

test("import-path consistency reports only non-canonical spellings with a clear alias", async (t) => {
  const files = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["./src/*"] } } }),
    "components.json": JSON.stringify({ aliases: { utils: "@/lib/utils" } }),
    "src/lib/utils.ts": "export function cn(v: string) { return v; }\n",
    "src/features/alias.ts": 'import { cn } from "@/lib/utils";\nexport const a = cn("a");\n',
    "src/features/relative.ts": 'import { cn } from "../lib/utils";\nexport const b = cn("b");\n',
    "src/features/same-1.ts": 'import { cn } from "@/lib/utils";\nexport const c = cn("c");\n',
    "src/features/same-2.ts": 'import { cn } from "@/lib/utils";\nexport const d = cn("d");\n',
    "src/other/utils.ts": "export const other = 1;\n",
    "src/features/other.ts": 'import { other } from "../other/utils";\nexport const e = other;\n',
    "src/features/dynamic.ts": 'export const load = (name: string) => import(`../lib/${name}`);\n',
    "src/features/ignored.ts": 'import { cn } from "../lib/utils";\nexport const f = cn("f");\n',
  };
  const root = workspace(t, files);
  const config = configFor({ imports: { enabled: true, ignore: ["src/features/ignored.ts"] } });
  const diagnostics = await collectAdvisories(root, snapshotFor(files), config);
  assert.deepEqual(
    diagnostics.map((item) => ({
      code: item.code,
      category: item.category,
      actionable: item.actionable,
      file: item.file,
      line: item.span?.line,
      message: item.message,
    })),
    [{
      code: "inconsistent_import_path",
      category: "imports",
      actionable: false,
      file: "src/features/relative.ts",
      line: 1,
      message: 'import "../lib/utils" resolves to src/lib/utils.ts; use the configured alias "@/lib/utils"',
    }],
  );
});

test("the static imports fixture resolves its canonical alias and stays advisory", async () => {
  const config = mergeConfig({
    analysis: { imports: { enabled: true, ignore: [] } },
    include: ["**/*.ts"],
  });
  const entries = [
    "src/lib/utils.ts",
    "src/features/alias.ts",
    "src/features/relative.ts",
    "src/features/consistent-a.ts",
    "src/features/consistent-b.ts",
  ];
  const snap = {
    files: entries.map((path) => ({
      path,
      contentHash: "blake3:fixture",
      moduleKind: "ts",
      parseStatus: "ok",
      generated: false,
      publicApi: false,
      package: "fixture",
      lines: 1,
    })),
    symbols: [],
    modules: [],
    entries: [],
    edges: [],
    sccs: [],
    live: entries.map((path) => `${path}#__module__`),
    candidates: [],
    unusedFiles: [],
    diagnostics: [],
  };
  const diagnostics = await collectAdvisories(importsFixture, snap, config);
  assert.deepEqual(diagnostics.map((item) => item.file), ["src/features/relative.ts"]);
  assert.equal(diagnostics[0].code, "inconsistent_import_path");
});

test("all-identical imports and ambiguous mappings produce no import diagnostic", async (t) => {
  const files = {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@/*": ["./src/*"], "~/*": ["./src/*"] } },
    }),
    "src/lib/utils.ts": "export const value = 1;\n",
    "src/a.ts": 'import { value } from "@/lib/utils";\nexport const a = value;\n',
    "src/b.ts": 'import { value } from "@/lib/utils";\nexport const b = value;\n',
    "src/c.ts": 'export const dynamic = () => import("@/lib/" + "utils");\n',
  };
  const root = workspace(t, files);
  const config = configFor({ imports: { enabled: true, ignore: [] } });
  assert.deepEqual(await collectAdvisories(root, snapshotFor(files), config), []);

  const ambiguousFiles = {
    ...files,
    "src/a.ts": 'import { value } from "./lib/utils";\nexport const a = value;\n',
  };
  const ambiguous = workspace(t, ambiguousFiles);
  assert.deepEqual(await collectAdvisories(ambiguous, snapshotFor(ambiguousFiles), config), []);
});

test("property liveness reports unread local object data and ignored component props only when closed", async (t) => {
  const files = {
    "src/data.tsx": [
      "const flags = { used: 1, stale: 2 };",
      "const escaped = { hidden: 3 };",
      "console.log(flags.used, escaped);",
      "function LocalCard({ title, ignoredProp }: { title: string; ignoredProp?: string }) {",
      "  return <div>{title}</div>;",
      "}",
      "function PassThrough({ title, rest }: { title: string; rest?: Record<string, unknown> }) {",
      "  return <div {...rest}>{title}</div>;",
      "}",
      "export function App() {",
      "  return <><LocalCard title=\"x\" /><PassThrough title=\"y\" /></>;",
      "}",
      "",
    ].join("\n"),
  };
  const root = workspace(t, files);
  const config = configFor({ heuristics: { propertyLiveness: true } });
  const diagnostics = await collectAdvisories(root, snapshotFor(files), config);
  assert.deepEqual(
    diagnostics.map((item) => ({ code: item.code, message: item.message, line: item.span?.line })),
    [
      {
        code: "unused_object_property",
        message: 'property "stale" of local object "flags" is never read',
        line: 1,
      },
      {
        code: "ignored_component_prop",
        message: 'component "LocalCard" accepts prop "ignoredProp" but never reads it',
        line: 4,
      },
    ],
  );
});

test("parallel keyed literals respect thresholds, ignore globs, and fail closed on spreads", async (t) => {
  const files = {
    "src/maps.ts": [
      "const one = { title: 'a', icon: 'a', color: 'a' };",
      "const two = { title: 'b', icon: 'b', color: 'b' };",
      "const three = { title: 'c', icon: 'c', color: 'c' };",
      "const spread = { ...one, title: 'd', icon: 'd', color: 'd' };",
      "export const used = [one, two, three, spread];",
      "",
    ].join("\n"),
    "src/ignored.ts": "const ignored = { title: 'x', icon: 'x', color: 'x' };\nexport const value = ignored;\n",
  };
  const root = workspace(t, files);
  const config = configFor({
    heuristics: { parallelKeyedLiterals: true, parallelKeyedLiteralMinKeys: 3, ignore: ["src/ignored.ts"] },
  });
  const diagnostics = await collectAdvisories(root, snapshotFor(files), config);
  assert.deepEqual(diagnostics.map((item) => item.code), ["parallel_keyed_literals"]);
  assert.match(diagnostics[0].message, /3 object literals share keys \(color, icon, title\)/u);
  assert.match(diagnostics[0].message, /src\/maps\.ts:1, src\/maps\.ts:2, src\/maps\.ts:3/u);
  assert.equal(diagnostics[0].actionable, false);

  const highThreshold = configFor({
    heuristics: { parallelKeyedLiterals: true, parallelKeyedLiteralMinKeys: 4 },
  });
  assert.deepEqual(await collectAdvisories(root, snapshotFor(files), highThreshold), []);
});

test("fake external stores require a no-op subscribe, constant snapshot, and no mutation", async (t) => {
  const files = {
    "src/store.ts": [
      'import { useSyncExternalStore } from "react";',
      "const SNAPSHOT = { online: true };",
      "export function subscribe() { return () => {}; }",
      "export function getSnapshot() { return SNAPSHOT; }",
      "export function useOnline() { return useSyncExternalStore(() => () => {}, getSnapshot); }",
      "",
    ].join("\n"),
    "src/mutated.ts": [
      'import { useSyncExternalStore } from "react";',
      "const SNAPSHOT = { online: true };",
      "function subscribe() { return () => {}; }",
      "function getSnapshot() { return SNAPSHOT; }",
      "export function mutate() { SNAPSHOT.online = false; }",
      "export function useOnline() { return useSyncExternalStore(() => () => {}, getSnapshot); }",
      "",
    ].join("\n"),
    "src/live.ts": [
      'import { useSyncExternalStore } from "react";',
      "let online = true;",
      "function subscribe(cb: () => void) { cb(); return () => {}; }",
      "export function useOnline() { return useSyncExternalStore(subscribe, () => online); }",
      "",
    ].join("\n"),
  };
  const root = workspace(t, files);
  const config = configFor({ heuristics: { fakeExternalStore: true } });
  const diagnostics = await collectAdvisories(root, snapshotFor(files), config);
  assert.deepEqual(
    diagnostics.map((item) => ({ code: item.code, file: item.file, message: item.message })),
    [{
      code: "fake_external_store",
      file: "src/store.ts",
      message: 'useSyncExternalStore has a no-op subscribe and constant snapshot "SNAPSHOT"; the store can never update',
    }],
  );
});

test("duplicate constants honor length, occurrence thresholds, ignores, and directive exclusions", async (t) => {
  const constant = "a deliberately long duplicated message";
  const files = {
    "src/a.ts": `export const a = ${JSON.stringify(constant)};\n`,
    "src/b.ts": `export const b = ${JSON.stringify(constant)};\n`,
    "src/c.ts": `export const c = ${JSON.stringify(constant)};\n`,
    "src/use-client-1.ts": '"use client";\nexport const componentA = 1;\n',
    "src/use-client-2.ts": '"use client";\nexport const componentB = 1;\n',
  };
  const root = workspace(t, files);
  const config = configFor({ heuristics: { duplicateConstants: true } });
  const diagnostics = await collectAdvisories(root, snapshotFor(files), config);
  assert.deepEqual(diagnostics.map((item) => item.code), ["duplicated_constant"]);
  assert.match(diagnostics[0].message, /appears 3 times across 3 file\(s\)/u);
  assert.equal(diagnostics[0].actionable, false);

  const ignored = configFor({
    heuristics: {
      duplicateConstants: true,
      duplicateConstantIgnore: [constant],
    },
  });
  assert.deepEqual(await collectAdvisories(root, snapshotFor(files), ignored), []);

  const directives = configFor({
    heuristics: { duplicateConstants: true, duplicateConstantMinLength: 1, duplicateConstantMinOccurrences: 2 },
  });
  const directiveFiles = {
    "src/use-client-1.ts": '"use client";\nexport const componentA = 1;\n',
    "src/use-client-2.ts": '"use client";\nexport const componentB = 1;\n',
  };
  assert.deepEqual(await collectAdvisories(
    root,
    snapshotFor(directiveFiles),
    directives,
  ), []);
});

test("tailwind utility shadowing is version-gated, ignores comments/strings, and uses exact spans", async (t) => {
  const files = {
    "package.json": JSON.stringify({ devDependencies: { tailwindcss: "^4.1.0" } }),
    "src/app.css": [
      '@layer utilities {',
      '  .text-balance { text-wrap: balance; }',
      '}',
      '/* .flex { display: flex; } */',
      '.card::before { content: ".block {"; }',
      '',
    ].join("\n"),
  };
  const root = workspace(t, files);
  const snap = snapshotFor({});
  const config = configFor({ heuristics: { shadowedTailwindUtilities: true } });
  const diagnostics = await collectAdvisories(root, snap, config);
  assert.deepEqual(
    diagnostics.map((item) => ({
      code: item.code,
      file: item.file,
      line: item.span?.line,
      column: item.span?.column,
    })),
    [{ code: "shadowed_tailwind_utility", file: "src/app.css", line: 2, column: 3 }],
  );

  const ignored = configFor({
    heuristics: { shadowedTailwindUtilities: true, shadowedTailwindIgnore: ["text-balance"] },
  });
  assert.deepEqual(await collectAdvisories(root, snap, ignored), []);

  writeFileSync(join(root, "package.json"), JSON.stringify({ devDependencies: { tailwindcss: "^2.2.0" } }));
  assert.deepEqual(await collectAdvisories(root, snap, config), []);
});

test("advisories are disabled by default and have no cleanup or finding authority", async () => {
  const config = mergeConfig();
  assert.equal(advisoryAnalysisEnabled(config), false);
  assert.deepEqual(await analyzeAdvisories({
    root: repoRoot,
    snapshot: snapshotFor({}),
    config,
  }), []);
  assert.equal(config.analysis.imports.enabled, false);
  assert.equal(config.analysis.heuristics.propertyLiveness, false);
  assert.equal(config.analysis.heuristics.parallelKeyedLiterals, false);
  assert.equal(config.analysis.heuristics.fakeExternalStore, false);
  assert.equal(config.analysis.heuristics.duplicateConstants, false);
  assert.equal(config.analysis.heuristics.shadowedTailwindUtilities, false);
});

test("CLI report and scan expose enabled advisories without creating candidates", { skip: !existsSync(join(repoRoot, "target", "debug", "shrike-engine")) }, () => {
  const cli = join(repoRoot, "packages", "cli", "src", "main.ts");
  const engine = process.env.SHRIKE_ENGINE ?? join(repoRoot, "target", "debug", "shrike-engine");
  const env = { ...process.env, SHRIKE_ENGINE: engine };
  const report = spawnSync(process.execPath, [cli, "report", "--json"], {
    cwd: importsFixture,
    encoding: "utf8",
    env,
  });
  assert.equal(report.status, 0, report.stderr);
  const parsedReport = JSON.parse(report.stdout);
  const schema = JSON.parse(
    readFileSync(join(repoRoot, "schemas", "cleanup-report.schema.json"), "utf8"),
  );
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  assert.equal(validate(parsedReport), true, JSON.stringify(validate.errors));
  assert.equal(parsedReport.summary.removableFiles, 0);
  assert.equal(parsedReport.summary.removableSymbols, 0);
  assert.equal(parsedReport.summary.diagnostics.informational, 1);
  assert.deepEqual(parsedReport.advisories.map((item) => ({
    code: item.code,
    file: item.file,
    actionable: item.actionable,
  })), [{ code: "inconsistent_import_path", file: "src/features/relative.ts", actionable: false }]);

  const scan = spawnSync(process.execPath, [cli, "scan", "--json"], {
    cwd: importsFixture,
    encoding: "utf8",
    env,
  });
  assert.equal(scan.status, 0, scan.stderr);
  const parsedScan = JSON.parse(scan.stdout);
  assert.deepEqual(parsedScan.advisories.map((item) => item.code), ["inconsistent_import_path"]);
  assert.equal(parsedScan.diagnosticsSummary.informational, 1);
  assert.equal(parsedScan.diagnosticsSummary.actionable, 0);
  assert.equal(parsedScan.candidates.length, 0);
});
