import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { analyzeSurface } from "../src/index.ts";

function workspace(t, files) {
  const root = mkdtempSync(join(tmpdir(), "shrike-surface-"));
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, text);
  }
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function snapshot(...paths) {
  return { files: paths.map((path) => ({ path })) };
}

const ALL = { env: true, i18n: true, config: true, assets: true };
const AST_FAMILIES = { env: true, i18n: true, config: true };

test("every family is opt-in", (t) => {
  const root = workspace(t, {
    ".env": "USED=1\nUNUSED=2\n",
    "locales/en.json": '{"greeting":"Hello","unused":"Unused"}\n',
    "public/used.svg": "<svg></svg>\n",
    "src/app.ts": "process.env.USED;\n",
  });
  const report = analyzeSurface(root, snapshot("src/app.ts"));
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(report.blockers, []);
  assert.deepEqual(report.summary, { env: 0, i18n: 0, config: 0, assets: 0, blockers: 0 });
});

test("static references leave only unused env, i18n, config, and asset keys", (t) => {
  const root = workspace(t, {
    ".env": "USED=1\nUNUSED=2\n",
    "locales/en.json": '{\n  "greeting": "Hello",\n  "unused": "Unused"\n}\n',
    "config/app.json": '{\n  "used": true,\n  "unused": false\n}\n',
    "config/app.schema.json": JSON.stringify({
      type: "object",
      properties: { used: { type: "boolean" }, unused: { type: "boolean" } },
    }),
    "public/used.svg": "<svg></svg>\n",
    "public/unused.svg": "<svg></svg>\n",
    "src/i18n.ts": "export function t(key: string): string {\n  return key;\n}\n",
    "src/app.ts": [
      'import config from "../config/app.json";',
      'import { t } from "./i18n.ts";',
      "export function main() {",
      "  const used = process.env.USED;",
      '  const logo = "/used.svg";',
      '  return `${t("greeting")} ${used} ${logo} ${config.used}`;',
      "}",
      "",
    ].join("\n"),
  });
  const report = analyzeSurface(root, snapshot("src/app.ts", "src/i18n.ts"), ALL);
  assert.deepEqual(report.blockers, []);
  assert.deepEqual(
    report.candidates.map((candidate) => [candidate.kind, candidate.file, candidate.key]),
    [
      ["unused-env-var", ".env", "UNUSED"],
      ["unused-config-key", "config/app.json", "unused"],
      ["unused-i18n-key", "locales/en.json", "unused"],
      ["unused-asset", "public/unused.svg", "unused.svg"],
    ],
  );
  assert.equal(report.candidates[1].line, 3);
  assert.equal(report.candidates[2].line, 3);
  assert.deepEqual(report.summary, { env: 1, i18n: 1, config: 1, assets: 1, blockers: 0 });
});

test("a dynamic env access blocks the family", (t) => {
  const root = workspace(t, {
    ".env": "A=1\n",
    "src/app.ts": "const env = process.env;\nexport const a = env.A;\n",
  });
  const report = analyzeSurface(root, snapshot("src/app.ts"), { env: true });
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(
    report.blockers.map((blocker) => [blocker.kind, blocker.file]),
    [["env-dynamic-access", "src/app.ts"]],
  );
});

test("a dynamic translation key blocks the family", (t) => {
  const root = workspace(t, {
    "locales/en.json": '{"greeting":"Hello"}\n',
    "src/app.ts": "export function main(t: (key: string) => string, key: string) {\n  return t(key);\n}\n",
  });
  const report = analyzeSurface(root, snapshot("src/app.ts"), { i18n: true });
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(
    report.blockers.map((blocker) => [blocker.kind, blocker.file]),
    [["i18n-dynamic-key", "src/app.ts"]],
  );
});

test("a config without a schema blocks instead of guessing", (t) => {
  const root = workspace(t, {
    "config/app.json": '{"a":1}\n',
    "src/app.ts": "export const value = 1;\n",
  });
  const report = analyzeSurface(root, snapshot("src/app.ts"), { config: true });
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(
    report.blockers.map((blocker) => blocker.kind),
    ["config-schema-unknown"],
  );
});

test("tool configuration files are not application config", (t) => {
  const root = workspace(t, {
    "shrike.config.json": '{"checks":[]}\n',
    "package.json": '{"name":"fixture"}\n',
    "tsconfig.json": '{"compilerOptions":{}}\n',
    "src/app.ts": "export const value = 1;\n",
  });
  const report = analyzeSurface(root, snapshot("src/app.ts"), { config: true });
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(report.blockers, []);
});

test("a computed config access blocks the family", (t) => {
  const root = workspace(t, {
    "config/app.json": '{"a":1,"b":2}\n',
    "config/app.schema.json": '{"properties":{"a":{},"b":{}}}\n',
    "src/app.ts": 'import config from "../config/app.json";\nconst key = "a";\nexport const value = config[key];\n',
  });
  const report = analyzeSurface(root, snapshot("src/app.ts"), { config: true });
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(
    report.blockers.map((blocker) => blocker.kind),
    ["config-dynamic-access"],
  );
});

test("a dynamic import blocks config analysis even with a static reader", (t) => {
  const root = workspace(t, {
    "config/app.json": '{"a":1,"b":2}\n',
    "config/app.schema.json": '{"properties":{"a":{},"b":{}}}\n',
    "src/app.ts": 'import config from "../config/app.json";\nexport const value = config.a;\n',
    "src/loader.ts": 'const path = "./other.json";\nexport const loaded = import(path);\n',
  });
  const report = analyzeSurface(root, snapshot("src/app.ts", "src/loader.ts"), { config: true });
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(
    report.blockers.map((blocker) => [blocker.kind, blocker.file]),
    [["config-reader-dynamic", "src/loader.ts"]],
  );
});

test("a constructed asset URL blocks the family", (t) => {
  const root = workspace(t, {
    "public/logo.svg": "<svg></svg>\n",
    "src/app.ts": 'const asset = "logo.svg";\nexport const image = new URL(asset, import.meta.url);\n',
  });
  const report = analyzeSurface(root, snapshot("src/app.ts"), { assets: true });
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(
    report.blockers.map((blocker) => blocker.kind),
    ["asset-dynamic-url"],
  );
});

test("the analysis cache is content-keyed", (t) => {
  const root = workspace(t, {
    ".env": "A=1\n",
    "src/app.ts": "export const value = 1;\n",
  });
  const cacheDir = join(root, ".shrike", "cache");
  const input = {
    files: [{ path: "src/app.ts" }],
    graphHash: "blake3:fixture",
  };
  const first = analyzeSurface(root, input, { env: true, cacheDir });
  assert.deepEqual(first.candidates.map((candidate) => candidate.key), ["A"]);
  const second = analyzeSurface(root, input, { env: true, cacheDir });
  assert.deepEqual(second, first);

  writeFileSync(join(root, ".env"), "A=1\nB=2\n");
  const third = analyzeSurface(root, input, { env: true, cacheDir });
  assert.deepEqual(third.candidates.map((candidate) => candidate.key), ["A", "B"]);
});

test("a corrupt cache entry is recomputed", (t) => {
  const root = workspace(t, {
    ".env": "A=1\n",
    "src/app.ts": "export const value = 1;\n",
  });
  const cacheDir = join(root, ".shrike", "cache");
  const input = { files: [{ path: "src/app.ts" }], graphHash: "blake3:fixture" };
  const first = analyzeSurface(root, input, { env: true, cacheDir });
  const directory = join(cacheDir, "analyses", "surface");
  const entry = readdirSync(directory)[0];
  assert.ok(entry);
  writeFileSync(
    join(directory, entry),
    JSON.stringify({ schemaVersion: "1.0", cacheVersion: "1", report: {} }),
  );
  const second = analyzeSurface(root, input, { env: true, cacheDir });
  assert.deepEqual(second, first);
});

test("comments and strings never count as static reads", (t) => {
  const root = workspace(t, {
    ".env": "COMMENTED=1\nQUOTED=2\n",
    "locales/en.json": '{"greeting":"Hello"}\n',
    "config/app.json": '{"commented":1,"quoted":2}\n',
    "config/app.schema.json": '{"properties":{"commented":{},"quoted":{}}}\n',
    "src/app.ts": [
      'import config from "../config/app.json";',
      "// process.env.COMMENTED and config.commented are prose",
      'const hint = "process.env.QUOTED config.quoted t(\\"greeting\\")";',
      "export const value = hint.length;",
      "",
    ].join("\n"),
  });
  const report = analyzeSurface(
    root,
    snapshot("src/app.ts"),
    { env: true, i18n: true, config: true },
  );
  assert.deepEqual(report.blockers, []);
  assert.deepEqual(
    report.candidates.map((candidate) => [candidate.kind, candidate.file, candidate.key]),
    [
      ["unused-env-var", ".env", "COMMENTED"],
      ["unused-env-var", ".env", "QUOTED"],
      ["unused-config-key", "config/app.json", "commented"],
      ["unused-config-key", "config/app.json", "quoted"],
      ["unused-i18n-key", "locales/en.json", "greeting"],
    ],
  );
});

test("component and document text keeps the conservative raw fallback", (t) => {
  const root = workspace(t, {
    ".env": "TEMPLATE=1\n",
    "locales/en.json": '{"template":"Hi"}\n',
    "config/app.json": '{"template":true}\n',
    "config/app.schema.json": '{"properties":{"template":{}}}\n',
    "public/used.svg": "<svg></svg>\n",
    "index.html": [
      '<html><body><img src="/used.svg" />',
      '<script type="module">',
      'import config from "./config/app.json";',
      'import { t } from "./src/i18n.ts";',
      'document.body.dataset.label = t("template");',
      "console.log(process.env.TEMPLATE, config.template);",
      "</script></body></html>",
      "",
    ].join("\n"),
  });
  const report = analyzeSurface(
    root,
    snapshot("index.html"),
    { env: true, i18n: true, config: true },
  );
  assert.deepEqual(report.blockers, []);
  assert.deepEqual(report.candidates, []);
});

test("every inert syntax position keeps the AST-backed families unused", (t) => {
  const reads = 'process.env.UNUSED config.unused t("greeting")';
  const wrappers = [
    { name: "line-comment", extension: "ts", body: `// ${reads}\nexport const value = 1;\n` },
    { name: "block-comment", extension: "ts", body: `/* ${reads} */\nexport const value = 1;\n` },
    { name: "string-literal", extension: "ts", body: `export const note = '${reads}';\n` },
    { name: "template-literal", extension: "ts", body: `export const note = \`${reads}\`;\n` },
    { name: "jsx-text", extension: "tsx", body: `export const A = () => <div>${reads}</div>;\n` },
  ];
  const imports = [
    'import config from "../config/app.json";',
    'import { t } from "./i18n.ts";',
    'export const marker = [config.used, t("used")].join(",");',
    "",
  ].join("\n");
  for (const wrapper of wrappers) {
    const path = `src/${wrapper.name}.${wrapper.extension}`;
    const root = workspace(t, {
      ".env": "UNUSED=1\n",
      "locales/en.json": '{"used":"Used","greeting":"Hello"}\n',
      "config/app.json": '{"used":true,"unused":true}\n',
      "config/app.schema.json": '{"properties":{"used":{},"unused":{}}}\n',
      "src/i18n.ts": 'export function t(key: string): string { return key; }\n',
      [path]: `${imports}${wrapper.body}`,
    });
    const report = analyzeSurface(root, snapshot(path, "src/i18n.ts"), AST_FAMILIES);
    assert.deepEqual(report.blockers, [], `${wrapper.name}: no blockers from inert text`);
    assert.deepEqual(
      report.candidates.map((candidate) => [candidate.kind, candidate.key]).sort(),
      [
        ["unused-config-key", "unused"],
        ["unused-env-var", "UNUSED"],
        ["unused-i18n-key", "greeting"],
      ],
      `${wrapper.name}: every family stays unused`,
    );
  }
});

test("assets are matched structurally and live references protect them", (t) => {
  const text = [
    'import "./styles.css";',
    "export function App() {",
    '  const icon = `/nested/used.png?w=1`;',
    '  return <img src="/live.png?v=2#top" srcSet="/base/base.png 1x" />;',
    "}",
    "export function Dead() {",
    '  return <img src="/dead.png" />;',
    "}",
    "// /mentioned.png is only prose",
    "const prose = `mentioned.png`;",
    "export const proseLength = prose.length;",
    "",
  ].join("\n");
  const appStart = text.indexOf("export function App");
  const deadStart = text.indexOf("export function Dead");
  const root = workspace(t, {
    "next.config.ts": 'export default { basePath: "/base" };\n',
    "public/live.png": "live",
    "public/dead.png": "dead",
    "public/mentioned.png": "mentioned",
    "public/nested/used.png": "used",
    "public/base.png": "base",
    "public/unused.png": "unused",
    "src/live.tsx": text,
    "src/styles.css": '.hero { background: url("/css.png"); }\n',
    "public/css.png": "css",
  });
  const input = {
    files: [{ path: "src/live.tsx" }],
    live: ["src/live.tsx#App"],
    candidates: ["src/live.tsx#Dead"],
    unusedFiles: [],
    symbols: [
      {
        key: "src/live.tsx#App",
        file: "src/live.tsx",
        span: { start: appStart, end: deadStart },
      },
      {
        key: "src/live.tsx#Dead",
        file: "src/live.tsx",
        span: { start: deadStart, end: text.length },
      },
    ],
  };
  const report = analyzeSurface(root, input, { assets: true });
  assert.deepEqual(report.blockers, []);
  assert.deepEqual(
    report.candidates.map((candidate) => [candidate.file, candidate.key]),
    [
      ["public/dead.png", "dead.png"],
      ["public/mentioned.png", "mentioned.png"],
      ["public/unused.png", "unused.png"],
    ],
  );
  const dead = report.candidates.find((candidate) => candidate.key === "dead.png");
  assert.deepEqual(dead?.deadReferrers, ["src/live.tsx"]);
  assert.match(dead?.detail ?? "", /referenced only by dead code/);
});

test("CSS url() and @import protect assets only when the stylesheet is live", (t) => {
  const root = workspace(t, {
    "public/live.png": "live",
    "public/imported.png": "imported",
    "public/dead.png": "dead",
    "public/unused.png": "unused",
    "src/live.tsx": [
      'import "./live.css";',
      "export const App = () => null;",
      "",
    ].join("\n"),
    "src/dead.tsx": 'import "./dead.css";\nexport const Dead = () => null;\n',
    "src/live.css": '@import "./nested.css";\n.a { background: url("/live.png"); }\n',
    "src/nested.css": '.b { background: url("/imported.png"); }\n',
    "src/dead.css": '.c { background: url("/dead.png"); }\n',
  });
  const input = {
    files: [
      { path: "src/live.tsx" },
      { path: "src/dead.tsx" },
    ],
    live: ["src/live.tsx#App"],
    candidates: ["src/dead.tsx#Dead"],
    unusedFiles: [],
    symbols: [
      { key: "src/live.tsx#App", file: "src/live.tsx", span: { start: 0, end: 10 } },
      { key: "src/dead.tsx#Dead", file: "src/dead.tsx", span: { start: 0, end: 10 } },
    ],
    modules: [
      { file: "src/live.tsx", specifiers: ["./live.css"] },
      { file: "src/dead.tsx", specifiers: ["./dead.css"] },
    ],
  };
  const report = analyzeSurface(root, input, { assets: true });
  assert.deepEqual(report.blockers, []);
  assert.deepEqual(
    report.candidates.map((candidate) => candidate.key),
    ["dead.png", "unused.png"],
  );
});

test("dynamic URLs block only their overlapping public scope", (t) => {
  const root = workspace(t, {
    "public/docs/a.png": "a",
    "public/images/b.png": "b",
    "public/unused.png": "c",
    "src/app.ts": [
      "export function App() {",
      '  const name = "a";',
      "  return fetch(`/docs/${name}.png`);",
      "}",
      'export const logo = "/images/b.png";',
      "",
    ].join("\n"),
  });
  const scoped = analyzeSurface(
    root,
    {
      files: [{ path: "src/app.ts" }],
      live: ["src/app.ts#App", "src/app.ts#logo"],
      candidates: [],
      unusedFiles: [],
    },
    { assets: true },
  );
  assert.deepEqual(
    scoped.blockers.map((blocker) => [blocker.kind, blocker.file]),
    [["asset-dynamic-url", "src/app.ts"]],
  );
  assert.match(scoped.blockers[0].reason, /docs\//);
  assert.deepEqual(scoped.candidates.map((candidate) => candidate.key), ["unused.png"]);

  writeFileSync(
    join(root, "src/app.ts"),
    'export function App(path: string) { return new URL(path, import.meta.url); }\n',
  );
  const global = analyzeSurface(root, { files: [{ path: "src/app.ts" }] }, { assets: true });
  assert.deepEqual(global.candidates, []);
  assert.equal(global.blockers.length, 1);
  assert.match(global.blockers[0].reason, /constructed dynamically/);
});

test("comments and dead-module mentions do not protect an asset", (t) => {
  const root = workspace(t, {
    "public/mentioned.png": "x",
    "src/app.ts": [
      "// /mentioned.png mentioned.png",
      'const note = "mentioned.png";',
      "export const value = note.length;",
      "",
    ].join("\n"),
  });
  const dead = analyzeSurface(
    root,
    {
      files: [{ path: "src/app.ts" }],
      live: ["src/app.ts#value"],
      candidates: [],
      unusedFiles: ["src/app.ts"],
    },
    { assets: true },
  );
  assert.deepEqual(dead.candidates.map((candidate) => candidate.key), ["mentioned.png"]);
  assert.deepEqual(dead.candidates[0].deadReferrers, ["src/app.ts"]);
});
