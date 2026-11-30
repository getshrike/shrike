import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { analyzeDependencies } from "../src/dependencies.ts";

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-dependencies-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, path, content) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function manifest(root, value, path = "package.json") {
  write(root, path, JSON.stringify(value, null, 2));
}

function snapshot(modules) {
  return {
    files: modules.map((module) => ({ path: module.path })),
    modules,
  };
}

function unusedNames(report) {
  return report.packages.flatMap((item) => item.unused.map((entry) => entry.name)).sort();
}

function unlistedNames(report) {
  return report.packages.flatMap((item) => item.unlisted.map((entry) => entry.name)).sort();
}

test("reports a dependency with no evidence and keeps an imported one", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { react: "^19.0.0", "left-pad": "^1.3.0" },
  });

  const report = analyzeDependencies(
    root,
    snapshot([{ path: "src/index.tsx", specifiers: ["react"], external: ["react"] }]),
  );

  assert.deepEqual(unusedNames(report), ["left-pad"]);
  assert.equal(report.packages[0].unused[0].kind, "dependencies");
  assert.equal(report.summary.unusedByKind.dependencies, 1);
});

test("reports a dependency imported only by dead modules with a reachability reason", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { react: "^19.0.0", "left-pad": "^1.3.0" },
  });

  const report = analyzeDependencies(root, {
    files: [{ path: "app/page.tsx" }, { path: "components/dead.tsx" }],
    modules: [
      { path: "app/page.tsx", specifiers: ["react"], external: ["react"] },
      {
        path: "components/dead.tsx",
        specifiers: ["left-pad"],
        external: ["left-pad"],
      },
    ],
    symbols: [
      { key: "app/page.tsx#__module__", kind: "module" },
      { key: "components/dead.tsx#__module__", kind: "module" },
    ],
    live: ["app/page.tsx#__module__"],
  });

  assert.deepEqual(unusedNames(report), ["left-pad"]);
  assert.match(report.packages[0].unused[0].reason, /no live symbols/);
  assert.match(report.packages[0].unused[0].reason, /components\/dead\.tsx/);
});

test("type-only references from dead modules do not keep a dependency used", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { "left-pad": "^1.3.0" },
  });

  const report = analyzeDependencies(root, {
    files: [{ path: "components/dead.ts" }],
    modules: [
      {
        path: "components/dead.ts",
        specifiers: [],
        external: [],
        typeRefs: ["left-pad"],
      },
    ],
    symbols: [{ key: "components/dead.ts#__module__", kind: "module" }],
    live: [],
  });

  assert.deepEqual(unusedNames(report), ["left-pad"]);
});

test("module liveness is not inferred when module symbols are missing", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { "left-pad": "^1.3.0" },
  });

  const report = analyzeDependencies(root, {
    files: [{ path: "components/dead.ts" }],
    modules: [
      {
        path: "components/dead.ts",
        specifiers: ["left-pad"],
        external: ["left-pad"],
      },
    ],
    live: [],
  });

  // Without a module symbol there is no proof the module is dead, so the
  // dependency stays used.
  assert.deepEqual(unusedNames(report), []);
});

test("package scripts and tool configs count as usage", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    scripts: { test: "vitest run" },
    devDependencies: { vitest: "^3.0.0", "typescript-eslint": "^8.0.0" },
  });
  write(root, "eslint.config.mjs", "import tseslint from 'typescript-eslint';\nexport default tseslint.config();\n");

  const report = analyzeDependencies(root, snapshot([]));

  assert.deepEqual(unusedNames(report), []);
});

test("file extensions and config filenames do not count as dependency usage", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    devDependencies: { tsx: "^4.0.0", json: "^11.0.0" },
  });
  write(
    root,
    "jest.config.js",
    "module.exports = { testMatch: ['**/*.test.tsx', '**/*.{js,ts,tsx}'] };\n",
  );
  write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { jsx: "react-jsx" } }));

  const report = analyzeDependencies(root, snapshot([]));

  assert.deepEqual(unusedNames(report), ["json", "tsx"]);
});

test("Next.js runtime packages, Turbopack loaders, and their types count as usage", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: {
      next: "^16.0.0",
      react: "^19.0.0",
      "react-dom": "^19.0.0",
      "left-pad": "^1.3.0",
    },
    devDependencies: {
      "@tailwindcss/turbopack": "^4.0.0",
      "@types/react-dom": "^19.0.0",
    },
  });
  write(
    root,
    "next.config.ts",
    [
      "const config = {",
      "  turbopack: {",
      '    rules: { "*.css": { loaders: ["@tailwindcss/turbopack"] } },',
      "  },",
      "};",
      "export default config;",
      "",
    ].join("\n"),
  );

  const report = analyzeDependencies(root, {
    files: [{ path: "app/page.tsx" }],
    modules: [{ path: "app/page.tsx", specifiers: [], external: [] }],
    entries: [{ symbol: "app/page.tsx#default", framework: "next-app" }],
  });

  // react-dom is required by Next.js, @types/react-dom follows its used
  // runtime package, and the Turbopack loader is named only in next.config.ts.
  // Knip 5.88.1 reports all three; each is a false positive.
  assert.deepEqual(unusedNames(report), ["left-pad"]);
});

test("Next.js reactCompiler enables babel-plugin-react-compiler", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: {
      next: "^16.0.0",
      react: "^19.0.0",
      "react-dom": "^19.0.0",
      "babel-plugin-react-compiler": "^1.0.0",
      "left-pad": "^1.3.0",
    },
  });
  write(
    root,
    "next.config.ts",
    ["const config = {", "  reactCompiler: true,", "};", "export default config;", ""].join(
      "\n",
    ),
  );

  const report = analyzeDependencies(root, {
    files: [{ path: "app/page.tsx" }],
    modules: [{ path: "app/page.tsx", specifiers: [], external: [] }],
    entries: [{ symbol: "app/page.tsx#default", framework: "next-app" }],
  });

  assert.deepEqual(unusedNames(report), ["left-pad"]);
});

test("Next.js reactCompiler options object and the Next.js 15 experimental form count as usage", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: {
      next: "^15.0.0",
      react: "^19.0.0",
      "react-dom": "^19.0.0",
      "babel-plugin-react-compiler": "^1.0.0",
    },
  });
  write(
    root,
    "next.config.mjs",
    [
      "const config = {",
      "  experimental: {",
      "    reactCompiler: { compilationMode: 'annotation' },",
      "  },",
      "};",
      "export default config;",
      "",
    ].join("\n"),
  );

  const report = analyzeDependencies(root, {
    files: [{ path: "app/page.tsx" }],
    modules: [{ path: "app/page.tsx", specifiers: [], external: [] }],
    entries: [{ symbol: "app/page.tsx#default", framework: "next-app" }],
  });

  assert.deepEqual(unusedNames(report), []);
});

test("a disabled reactCompiler does not keep babel-plugin-react-compiler", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: {
      next: "^16.0.0",
      react: "^19.0.0",
      "react-dom": "^19.0.0",
      "babel-plugin-react-compiler": "^1.0.0",
    },
  });
  write(
    root,
    "next.config.ts",
    ["const config = {", "  reactCompiler: false,", "};", "export default config;", ""].join(
      "\n",
    ),
  );

  const report = analyzeDependencies(root, {
    files: [{ path: "app/page.tsx" }],
    modules: [{ path: "app/page.tsx", specifiers: [], external: [] }],
    entries: [{ symbol: "app/page.tsx#default", framework: "next-app" }],
  });

  assert.deepEqual(unusedNames(report), ["babel-plugin-react-compiler"]);
});

test("a requirement of a used dependency is not reported unused", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { "@mui/material": "^5.0.0", "@emotion/react": "^11.0.0" },
  });

  const report = analyzeDependencies(
    root,
    snapshot([
      {
        path: "src/theme.ts",
        specifiers: ["@mui/material"],
        external: ["@mui/material"],
      },
    ]),
  );

  assert.deepEqual(unusedNames(report), []);
});

test("reports unlisted packages but ignores tool packages", (t) => {
  const root = makeRepo(t);
  manifest(root, { name: "fixture", dependencies: { react: "^19.0.0" } });

  const report = analyzeDependencies(
    root,
    snapshot([
      {
        path: "src/app.tsx",
        specifiers: ["react", "lodash", "@shrike/cli/config"],
        external: ["react", "lodash", "@shrike/cli/config"],
      },
    ]),
  );

  assert.deepEqual(unlistedNames(report), ["lodash"]);
  assert.deepEqual(report.packages[0].unlisted[0].importedBy, ["src/app.tsx"]);
});

test("standalone examples do not report unlisted root dependencies", (t) => {
  const root = makeRepo(t);
  manifest(root, { name: "fixture", dependencies: { react: "^19.0.0" } });

  const report = analyzeDependencies(
    root,
    snapshot([
      {
        path: "examples/demo/src/main.tsx",
        specifiers: ["react", "three"],
        external: ["react", "three"],
      },
    ]),
  );

  assert.deepEqual(unlistedNames(report), []);
});

test("peer, optional, type, workspace, and ignored dependencies are never unused", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { react: "^19.0.0", sharp: "^0.33.0" },
    devDependencies: { "@types/node": "^24.0.0", "internal-ui": "workspace:*" },
    peerDependencies: { "react-dom": "^19.0.0" },
    optionalDependencies: { fsevents: "^2.0.0" },
  });

  const report = analyzeDependencies(
    root,
    snapshot([{ path: "src/index.tsx", specifiers: ["react"], external: ["react"] }]),
    ["sharp"],
  );

  assert.deepEqual(unusedNames(report), []);
});

test("bundled dependencies are never unused", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: {
      "bundled-array": "^1.0.0",
      unused: "^1.0.0",
    },
    bundleDependencies: ["bundled-array"],
  });

  const report = analyzeDependencies(
    root,
    snapshot([{ path: "src/index.ts", specifiers: [], external: [] }]),
  );

  assert.deepEqual(unusedNames(report), ["unused"]);
});

test("bundledDependencies true protects every runtime dependency", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { one: "^1.0.0", two: "^1.0.0" },
    devDependencies: { tool: "^1.0.0" },
    bundledDependencies: true,
  });

  const report = analyzeDependencies(
    root,
    snapshot([{ path: "src/index.ts", specifiers: [], external: [] }]),
  );

  assert.deepEqual(unusedNames(report), ["tool"]);
});

test("a nested package may import a dependency hoisted to its ancestor", (t) => {
  const root = makeRepo(t);
  manifest(root, { name: "fixture", dependencies: { react: "^19.0.0" } });
  manifest(root, { name: "web" }, "apps/web/package.json");
  write(root, "src/root.ts", "export const root = 1;\n");

  const report = analyzeDependencies(root, {
    files: [{ path: "src/root.ts" }, { path: "apps/web/src/page.tsx" }],
    modules: [
      { path: "src/root.ts", specifiers: ["react"], external: ["react"] },
      { path: "apps/web/src/page.tsx", specifiers: ["react"], external: ["react"] },
    ],
  });

  assert.deepEqual(unlistedNames(report), []);
  assert.deepEqual(unusedNames(report), []);
});

test("type-position imports are dependency evidence", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    devDependencies: { "postcss-load-config": "^6.0.0" },
  });

  const report = analyzeDependencies(
    root,
    snapshot([
      {
        path: "postcss.config.mjs",
        specifiers: [],
        external: [],
        typeRefs: ["postcss-load-config"],
      },
    ]),
  );

  assert.deepEqual(unusedNames(report), []);
});

test("type-position imports do not create unlisted findings", (t) => {
  const root = makeRepo(t);
  manifest(root, { name: "fixture" });

  const report = analyzeDependencies(
    root,
    snapshot([
      {
        path: "postcss.config.mjs",
        specifiers: [],
        external: [],
        typeRefs: ["postcss-load-config"],
      },
    ]),
  );

  assert.deepEqual(unlistedNames(report), []);
});

test("a type package follows its used runtime package", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { "@babel/core": "^7.0.0" },
    devDependencies: { "@types/babel__core": "^7.0.0" },
  });

  const report = analyzeDependencies(
    root,
    snapshot([
      { path: "src/transform.ts", specifiers: ["@babel/core"], external: ["@babel/core"] },
    ]),
  );

  assert.deepEqual(unusedNames(report), []);
});

test("a type package is stale when its runtime package is unused", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { "@babel/core": "^7.0.0" },
    devDependencies: { "@types/babel__core": "^7.0.0" },
  });

  const report = analyzeDependencies(root, snapshot([]));

  assert.deepEqual(unusedNames(report), ["@babel/core", "@types/babel__core"]);
});

test("ambient and tsconfig type packages are kept", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    devDependencies: { "@types/node": "^24.0.0", "@types/custom": "^1.0.0" },
  });
  write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { types: ["custom"] } }));

  const report = analyzeDependencies(root, snapshot([]));

  assert.deepEqual(unusedNames(report), []);
});

test("a package provided by a used dependency is transitive, not unlisted", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { "@mui/material": "^5.0.0" },
  });

  const report = analyzeDependencies(
    root,
    snapshot([
      {
        path: "src/theme.ts",
        specifiers: ["@mui/material"],
        external: ["@mui/material"],
      },
      {
        path: "src/box.tsx",
        specifiers: ["@emotion/react"],
        external: ["@emotion/react"],
      },
    ]),
  );

  assert.deepEqual(unlistedNames(report), []);
  assert.deepEqual(
    report.packages[0].transitive.map((entry) => entry.name),
    ["@emotion/react"],
  );
  assert.equal(report.summary.transitive, 1);
});

test("framework entries keep the packages the framework runs", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { next: "^16.0.0", react: "^19.0.0", "react-dom": "^19.0.0" },
  });

  const report = analyzeDependencies(root, {
    files: [{ path: "app/page.tsx" }],
    modules: [{ path: "app/page.tsx", specifiers: [], external: [] }],
    entries: [{ symbol: "app/page.tsx#default", framework: "next-app" }],
  });

  assert.deepEqual(unusedNames(report), []);
});

test("a framework entry does not hide an unrelated unused package", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: {
      next: "^16.0.0",
      react: "^19.0.0",
      "left-pad": "^1.3.0",
    },
  });

  const report = analyzeDependencies(root, {
    files: [{ path: "app/page.tsx" }],
    modules: [{ path: "app/page.tsx", specifiers: [], external: [] }],
    entries: [{ symbol: "app/page.tsx#default", framework: "next-app" }],
  });

  assert.deepEqual(unusedNames(report), ["left-pad"]);
});

function misplacedNames(report) {
  return report.packages.flatMap((item) =>
    item.misplaced.map((entry) => `${entry.name}:${entry.kind}->${entry.targetKind}`),
  ).sort();
}

test("a runtime dependency used only by tests is moved to devDependencies", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { "test-only": "^1.0.0", runtime: "^1.0.0" },
  });

  const report = analyzeDependencies(root, snapshot([
    { path: "src/a.test.ts", specifiers: ["test-only"], external: ["test-only"] },
    { path: "src/a.ts", specifiers: ["runtime"], external: ["runtime"] },
  ]));

  assert.deepEqual(misplacedNames(report), ["test-only:dependencies->devDependencies"]);
});

test("a dev dependency imported by production code is moved to dependencies", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    devDependencies: { "runtime-helper": "^1.0.0", "test-only": "^1.0.0" },
  });

  const report = analyzeDependencies(root, snapshot([
    { path: "src/a.ts", specifiers: ["runtime-helper"], external: ["runtime-helper"] },
    { path: "src/a.test.ts", specifiers: ["test-only"], external: ["test-only"] },
  ]));

  assert.deepEqual(misplacedNames(report), ["runtime-helper:devDependencies->dependencies"]);
});

test("a config-file import does not promote a dev dependency", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    devDependencies: { eslint: "^9.0.0", "eslint-config-next": "^16.0.0" },
  });

  const report = analyzeDependencies(root, snapshot([
    {
      path: "eslint.config.mjs",
      specifiers: ["eslint", "eslint-config-next"],
      external: ["eslint", "eslint-config-next"],
    },
  ]));

  assert.deepEqual(misplacedNames(report), []);
});

test("type-only production references do not promote a dev dependency", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    devDependencies: { "@types/runtime": "^1.0.0" },
  });

  const report = analyzeDependencies(root, snapshot([
    { path: "src/a.ts", specifiers: [], typeRefs: ["@types/runtime"], external: [] },
  ]));

  assert.deepEqual(misplacedNames(report), []);
});

test("a dynamic access in the package scope suppresses dependency moves", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { "test-only": "^1.0.0" },
  });

  const report = analyzeDependencies(root, {
    files: [{ path: "src/a.test.ts" }, { path: "src/a.ts" }],
    modules: [
      { path: "src/a.test.ts", specifiers: ["test-only"], external: ["test-only"] },
      { path: "src/a.ts", specifiers: [], external: [] },
    ],
    unknowns: [{ reason: "dynamic import", file: "src/a.ts" }],
  });

  assert.deepEqual(misplacedNames(report), []);
});

test("a bundled runtime dependency is never moved", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { bundled: "^1.0.0" },
    bundledDependencies: ["bundled"],
  });

  const report = analyzeDependencies(root, snapshot([
    { path: "src/a.test.ts", specifiers: ["bundled"], external: ["bundled"] },
  ]));

  assert.deepEqual(misplacedNames(report), []);
});

test("a dependency used only by tooling is moved to devDependencies", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    scripts: { lint: "tool" },
    dependencies: { tool: "^1.0.0" },
  });

  const report = analyzeDependencies(root, snapshot([]));

  assert.deepEqual(misplacedNames(report), ["tool:dependencies->devDependencies"]);
});

test("a dependency used by both production and development stays put", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { shared: "^1.0.0" },
  });

  const report = analyzeDependencies(root, snapshot([
    { path: "src/a.ts", specifiers: ["shared"], external: ["shared"] },
    { path: "src/a.test.ts", specifiers: ["shared"], external: ["shared"] },
  ]));

  assert.deepEqual(misplacedNames(report), []);
});

test("peer and optional dependencies are never moved", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    peerDependencies: { peer: "^1.0.0" },
    optionalDependencies: { optional: "^1.0.0" },
  });

  const report = analyzeDependencies(root, snapshot([
    { path: "src/a.test.ts", specifiers: ["peer", "optional"], external: ["peer", "optional"] },
  ]));

  assert.deepEqual(misplacedNames(report), []);
});

test("a dev dependency used by production and tests is still promoted", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    devDependencies: { shared: "^1.0.0" },
  });

  const report = analyzeDependencies(root, snapshot([
    { path: "src/a.ts", specifiers: ["shared"], external: ["shared"] },
    { path: "src/a.test.ts", specifiers: ["shared"], external: ["shared"] },
  ]));

  assert.deepEqual(misplacedNames(report), ["shared:devDependencies->dependencies"]);
});

test("a framework entry alone does not promote a dev dependency", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    devDependencies: { react: "^19.0.0" },
  });

  const report = analyzeDependencies(root, {
    files: [{ path: "src/index.tsx" }],
    modules: [{ path: "src/index.tsx", specifiers: [], external: [] }],
    entries: [{ symbol: "src/index.tsx#__module__", framework: "react" }],
  });

  assert.deepEqual(misplacedNames(report), []);
});

test("a direct production import promotes a dev dependency even with a framework entry", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    devDependencies: { react: "^19.0.0" },
  });

  const report = analyzeDependencies(root, {
    files: [{ path: "src/index.tsx" }],
    modules: [{ path: "src/index.tsx", specifiers: ["react"], external: ["react"] }],
    entries: [{ symbol: "src/index.tsx#__module__", framework: "react" }],
  });

  assert.deepEqual(misplacedNames(report), ["react:devDependencies->dependencies"]);
});

test("a generated or unparsed file in the package scope suppresses dependency moves", (t) => {
  const root = makeRepo(t);
  manifest(root, {
    name: "fixture",
    dependencies: { "test-only": "^1.0.0", "parse-only": "^1.0.0" },
  });

  const generated = analyzeDependencies(root, {
    files: [
      { path: "src/a.test.ts" },
      { path: "src/generated.ts", generated: true },
    ],
    modules: [
      { path: "src/a.test.ts", specifiers: ["test-only"], external: ["test-only"] },
      { path: "src/generated.ts", specifiers: [], external: [] },
    ],
  });
  assert.deepEqual(misplacedNames(generated), []);

  const unparsed = analyzeDependencies(root, {
    files: [
      { path: "src/a.test.ts" },
      { path: "src/broken.ts", parseStatus: "error" },
    ],
    modules: [
      { path: "src/a.test.ts", specifiers: ["parse-only"], external: ["parse-only"] },
      { path: "src/broken.ts", specifiers: [], external: [] },
    ],
  });
  assert.deepEqual(misplacedNames(unparsed), []);
});

test("engine-discovered manifests replace the JavaScript walk", (t) => {
  const root = makeRepo(t);
  assert.equal(analyzeDependencies(root, snapshot([])).packages.length, 0);

  const report = analyzeDependencies(root, snapshot([]), [], [{
    directory: "",
    json: { name: "engine-fixture", dependencies: { unused: "^1.0.0" } },
  }]);
  assert.equal(report.packages.length, 1);
  assert.equal(report.packages[0].name, "engine-fixture");
  assert.deepEqual(unusedNames(report), ["unused"]);
});
