#!/usr/bin/env node
/**
 * Deterministic, tool-independent corpus generator.
 *
 * Writes a TypeScript monorepo and `truth.json`. Labels come only from this
 * file's fixed spec: every `dead` item has no emitted path from a declared
 * entry, every `live` item is reached from one. No analyzer is consulted.
 * Same seed => byte-identical files and labels (checked by verify.mjs).
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith("--")) flags[argv[i].slice(2)] = argv[i + 1];
  }
  return flags;
}

export function generate({ out, seed = 42, files = 1000 }) {
  const target = resolve(out);
  rmSync(target, { recursive: true, force: true });
  const sources = new Map();
  const items = [];
  const cases = [];
  const entryImports = [];
  const entryUses = [];
  const pkg = (id) => `packages/case-${id}`;
  const src = (id, name) => `${pkg(id)}/src/${name}`;
  // Standard TypeScript specifiers: no explicit .ts/.tsx extension. Tools that
  // use the TS language service require this; labels keep the real file path.
  const spec = (path) => path.replace(/\.(ts|tsx)$/, "");

  function put(path, text) { sources.set(path, text.endsWith("\n") ? text : `${text}\n`); }
  function addCase(id, category, scope, description) { cases.push({ id, category, scope, description }); }
  function label(id, unit, key, value) { items.push({ case: id, unit, key, label: value }); }
  function use(id, filePath, names) {
    entryImports.push(`import { ${names.join(", ")} } from "../../../${spec(filePath)}";`);
    entryUses.push(...names.map((name) => `void ${name};`));
  }
  function casePackage(id, extra = {}) {
    put(`${pkg(id)}/package.json`, `${JSON.stringify({
      name: `@bench/case-${id}`,
      private: true,
      type: "module",
      ...extra,
    }, null, 2)}\n`);
    put(`${pkg(id)}/tsconfig.json`, `${JSON.stringify({
      extends: "../../tsconfig.base.json",
      compilerOptions: { composite: true, rootDir: "src" },
      include: ["src"],
    }, null, 2)}\n`);
  }

  // Root manifests -----------------------------------------------------------
  put("package.json", `${JSON.stringify({
    name: "bench-corpus",
    private: true,
    type: "module",
    workspaces: ["apps/*", "packages/*", "packages/case-*"],
    dependencies: { "used-pkg": "^1.0.0", "dead-pkg": "^1.0.0" },
  }, null, 2)}\n`);
  put("tsconfig.base.json", `${JSON.stringify({
    compilerOptions: {
      module: "esnext",
      moduleResolution: "bundler",
      target: "es2022",
      strict: true,
      jsx: "preserve",
      skipLibCheck: true,
    },
  }, null, 2)}\n`);
  put("tsconfig.json", `${JSON.stringify({
    extends: "./tsconfig.base.json",
    compilerOptions: {
      baseUrl: ".",
      paths: { "@case/*": ["packages/case-tsconfig-paths/src/*"] },
    },
    include: ["apps/**/*", "packages/**/*"],
    exclude: ["node_modules", "**/dist", "**/.next"],
  }, null, 2)}\n`);
  put(".gitignore", "node_modules\n.shrike\n.fallow\n.knip\n.next\n");
  // Resolution stubs: tools skip node_modules as source, but an installed
  // package is required for dependency-usage detection to be meaningful.
  for (const name of ["used-pkg", "dead-pkg"]) {
    put(`node_modules/${name}/package.json`, `${JSON.stringify({ name, version: "1.0.0", main: "index.js" }, null, 2)}\n`);
    put(`node_modules/${name}/index.js`, "module.exports = {};\n");
  }
  // depcheck scans the root package only, so the manifest use must be visible
  // from a root-level source file as well as from the workspace entry.
  put("index.ts", "import \"used-pkg\";\nexport const rootEntry = true;\n");

  // Case: plain exports ------------------------------------------------------
  {
    const id = "plain-exports";
    addCase(id, "export", ["symbol"], "unused function and multi-declarator const beside used siblings");
    casePackage(id);
    put(src(id, "plain.ts"),
      "export function plainLive(value: string): string { return value.trim(); }\n" +
      "export function plainDead(): string { return \"dead\"; }\n" +
      "export const plainLiveConst = 1, plainDeadConst = 2;\n");
    use(id, src(id, "plain.ts"), ["plainLive", "plainLiveConst"]);
    label(id, "symbol", `${src(id, "plain.ts")}#plainDead`, "dead");
    label(id, "symbol", `${src(id, "plain.ts")}#plainDeadConst`, "dead");
    label(id, "symbol", `${src(id, "plain.ts")}#plainLive`, "live");
    label(id, "symbol", `${src(id, "plain.ts")}#plainLiveConst`, "live");
  }

  // Case: type-only exports --------------------------------------------------
  {
    const id = "type-only";
    addCase(id, "type", ["symbol"], "type-only export used by an import type versus unused types");
    casePackage(id);
    put(src(id, "types.ts"),
      "export interface TypeLive { readonly id: number; }\n" +
      "export interface TypeDead { readonly id: number; }\n" +
      "export type AliasDead = string;\n");
    entryImports.push(`import type { TypeLive } from "../../../${spec(src(id, "types.ts"))}";`);
    entryUses.push("const typeLive: TypeLive = { id: 1 }; void typeLive;");
    label(id, "symbol", `${src(id, "types.ts")}#TypeDead`, "dead");
    label(id, "symbol", `${src(id, "types.ts")}#AliasDead`, "dead");
    label(id, "symbol", `${src(id, "types.ts")}#TypeLive`, "live");
  }

  // Case: whole unused file --------------------------------------------------
  {
    const id = "unused-file";
    addCase(id, "file", ["file", "symbol"], "an unreferenced module with two dead exports");
    casePackage(id);
    put(src(id, "orphan.ts"),
      "export const orphanValue = 3;\n" +
      "export function orphanHelper(): number { return orphanValue; }\n");
    label(id, "file", src(id, "orphan.ts"), "dead");
    label(id, "symbol", `${src(id, "orphan.ts")}#orphanValue`, "dead");
    label(id, "symbol", `${src(id, "orphan.ts")}#orphanHelper`, "dead");
  }

  // Case: barrel aliases -----------------------------------------------------
  {
    const id = "barrel-alias";
    addCase(id, "barrel", ["symbol"], "named re-export alias unused while its sibling is used");
    casePackage(id);
    put(src(id, "impl.ts"),
      "export function barrelLive(): string { return \"live\"; }\n" +
      "export function barrelDead(): string { return \"dead\"; }\n");
    put(src(id, "barrel.ts"),
      "export { barrelLive, barrelDead } from \"./impl\";\n");
    use(id, src(id, "barrel.ts"), ["barrelLive"]);
    label(id, "symbol", `${src(id, "barrel.ts")}#barrelDead`, "dead");
    label(id, "symbol", `${src(id, "impl.ts")}#barrelDead`, "dead");
    label(id, "symbol", `${src(id, "barrel.ts")}#barrelLive`, "live");
    label(id, "symbol", `${src(id, "impl.ts")}#barrelLive`, "live");
  }

  // Case: re-export chain ----------------------------------------------------
  {
    const id = "reexport-chain";
    addCase(id, "barrel", ["symbol"], "two-hop re-export chain with one dead leaf");
    casePackage(id);
    put(src(id, "b.ts"),
      "export const chainLive = \"live\";\n" +
      "export const chainDead = \"dead\";\n");
    put(src(id, "a.ts"),
      "export { chainLive, chainDead } from \"./b\";\n");
    use(id, src(id, "a.ts"), ["chainLive"]);
    label(id, "symbol", `${src(id, "a.ts")}#chainDead`, "dead");
    label(id, "symbol", `${src(id, "b.ts")}#chainDead`, "dead");
    label(id, "symbol", `${src(id, "a.ts")}#chainLive`, "live");
    label(id, "symbol", `${src(id, "b.ts")}#chainLive`, "live");
  }

  // Case: dynamic import and side-effect import -----------------------------
  {
    const id = "dynamic-import";
    addCase(id, "dynamic", ["symbol"], "module reached only by a dynamic import stays live");
    casePackage(id);
    put(src(id, "dynamic.ts"), "export const dynamicLive = \"dyn\";\n");
    put(src(id, "never.ts"), "export const neverDynamicDead = \"n\";\n");
    entryImports.push(`void import("../../../${spec(src(id, "dynamic.ts"))}");`);
    label(id, "symbol", `${src(id, "never.ts")}#neverDynamicDead`, "dead");
    label(id, "symbol", `${src(id, "dynamic.ts")}#dynamicLive`, "live");
  }
  {
    const id = "side-effect";
    addCase(id, "side-effect", ["file"], "side-effect-only import must not be reported as an unused file");
    casePackage(id);
    put(src(id, "side.ts"), "console.log(\"side effect module\");\n");
    entryImports.push(`import "../../../${spec(src(id, "side.ts"))}";`);
    label(id, "file", src(id, "side.ts"), "live");
  }

  // Case: JSX component ------------------------------------------------------
  {
    const id = "jsx-component";
    addCase(id, "jsx", ["symbol", "file"], "JSX-referenced component versus an unused sibling");
    casePackage(id);
    put(src(id, "Card.tsx"),
      "export function JsxCard() { return <div>card</div>; }\n");
    put(src(id, "UnusedCard.tsx"),
      "export function JsxUnusedCard() { return <div>unused</div>; }\n");
    entryImports.push(`import { JsxCard } from "../../../${spec(src(id, "Card.tsx"))}";`);
    entryUses.push("const jsxCard = <JsxCard />; void jsxCard;");
    label(id, "symbol", `${src(id, "UnusedCard.tsx")}#JsxUnusedCard`, "dead");
    label(id, "file", src(id, "UnusedCard.tsx"), "dead");
    label(id, "symbol", `${src(id, "Card.tsx")}#JsxCard`, "live");
    label(id, "file", src(id, "Card.tsx"), "live");
  }

  // Case: class, namespace ---------------------------------------------------
  {
    const id = "class-namespace";
    addCase(id, "declaration", ["symbol"], "used class beside a dead class and a dead namespace");
    casePackage(id);
    put(src(id, "classes.ts"),
      "export class LiveClass { value = 1; }\n" +
      "export class DeadClass { value = 2; }\n" +
      "export namespace DeadNamespace { export const nested = 3; }\n");
    use(id, src(id, "classes.ts"), ["LiveClass"]);
    label(id, "symbol", `${src(id, "classes.ts")}#DeadClass`, "dead");
    label(id, "symbol", `${src(id, "classes.ts")}#DeadNamespace`, "dead");
    label(id, "symbol", `${src(id, "classes.ts")}#LiveClass`, "live");
  }

  // Case: package.json entry and conditional exports ------------------------
  {
    const id = "package-entry";
    addCase(id, "package", ["symbol", "file"], "package.json exports protects public API while an unreferenced private file is dead");
    casePackage(id, { exports: { ".": "./src/public.ts" } });
    put(src(id, "public.ts"), "export const publicApi = \"api\";\n");
    put(src(id, "privateDead.ts"), "export const privateDead = \"p\";\n");
    label(id, "file", src(id, "privateDead.ts"), "dead");
    label(id, "symbol", `${src(id, "public.ts")}#publicApi`, "live");
  }
  {
    const id = "conditional-exports";
    addCase(id, "package", ["symbol"], "import/default conditional export targets are both live");
    casePackage(id, { exports: { ".": { import: "./src/import.ts", default: "./src/default.ts" } } });
    put(src(id, "import.ts"), "export const condLive = \"import\";\n");
    put(src(id, "default.ts"), "export const condDefaultLive = \"default\";\n");
    label(id, "symbol", `${src(id, "import.ts")}#condLive`, "live");
    label(id, "symbol", `${src(id, "default.ts")}#condDefaultLive`, "live");
  }

  // Case: #imports map -------------------------------------------------------
  {
    const id = "internal-imports";
    addCase(id, "package", ["symbol"], "package #imports map keeps an internal helper live");
    casePackage(id, {
      exports: { ".": "./src/index.ts" },
      imports: { "#internal/*": "./src/internal/*.ts" },
    });
    put(src(id, "internal/helper.ts"), "export const internalLive = 1;\n");
    put(src(id, "internal/dead.ts"), "export const internalDead = 2;\n");
    put(src(id, "index.ts"), "export { internalLive } from \"#internal/helper\";\n");
    entryImports.push(`import { internalLive } from "../../../${spec(src(id, "index.ts"))}";`);
    entryUses.push("void internalLive;");
    label(id, "symbol", `${src(id, "internal/dead.ts")}#internalDead`, "dead");
    label(id, "symbol", `${src(id, "internal/helper.ts")}#internalLive`, "live");
  }

  // Case: tsconfig paths -----------------------------------------------------
  {
    const id = "tsconfig-paths";
    addCase(id, "resolution", ["symbol"], "tsconfig path alias resolves to a live export");
    casePackage(id);
    put(src(id, "aliased.ts"), "export const aliasedLive = 1;\n");
    put(src(id, "dead.ts"), "export const aliasedDead = 2;\n");
    entryImports.push(`import { aliasedLive } from "@case/aliased";`);
    entryUses.push("void aliasedLive;");
    label(id, "symbol", `${src(id, "dead.ts")}#aliasedDead`, "dead");
    label(id, "symbol", `${src(id, "aliased.ts")}#aliasedLive`, "live");
  }

  // Case: default re-export --------------------------------------------------
  {
    const id = "default-reexport";
    addCase(id, "barrel", ["symbol"], "renamed default re-export used while its sibling is dead");
    casePackage(id);
    put(src(id, "base.ts"),
      "export default function baseDefault(): string { return \"base\"; }\n" +
      "export const baseDead = 1;\n");
    put(src(id, "alias.ts"),
      "export { default as RenamedDefault } from \"./base\";\n" +
      "export { baseDead } from \"./base\";\n");
    use(id, src(id, "alias.ts"), ["RenamedDefault"]);
    label(id, "symbol", `${src(id, "alias.ts")}#baseDead`, "dead");
    label(id, "symbol", `${src(id, "base.ts")}#baseDead`, "dead");
    label(id, "symbol", `${src(id, "alias.ts")}#RenamedDefault`, "live");
    label(id, "symbol", `${src(id, "base.ts")}#default`, "live");
  }

  // Case: shadowed local -----------------------------------------------------
  {
    const id = "shadowing";
    addCase(id, "scope", ["symbol"], "an imported symbol with a shadowed local stays live");
    casePackage(id);
    put(src(id, "shadow.ts"),
      "export const shadowLive = 1;\n" +
      "export const shadowDead = 2;\n");
    use(id, src(id, "shadow.ts"), ["shadowLive"]);
    entryUses.push("{ const shadowLive = 9; void shadowLive; }");
    label(id, "symbol", `${src(id, "shadow.ts")}#shadowDead`, "dead");
    label(id, "symbol", `${src(id, "shadow.ts")}#shadowLive`, "live");
  }

  // Framework entries -------------------------------------------------------
  put("apps/web/package.json", `${JSON.stringify({
    name: "@bench/web",
    private: true,
    type: "module",
    main: "./src/index.tsx",
    exports: { ".": "./src/index.tsx" },
    dependencies: {
      next: "^16.0.0",
      react: "^19.1.0",
      "react-dom": "^19.1.0",
    },
  }, null, 2)}\n`);
  put("apps/web/tsconfig.json", `${JSON.stringify({
    extends: "../../tsconfig.base.json",
    compilerOptions: { composite: true },
    include: ["app", "src", "components", "lib"],
  }, null, 2)}\n`);
  put("apps/web/app/layout.tsx",
    "export default function Layout({ children }: { children: React.ReactNode }) {\n" +
    "  return <html lang=\"en\"><body>{children}</body></html>;\n" +
    "}\n");
  put("apps/web/lib/usedByPage.ts", "export const pageHelper = \"helper\";\n");
  put("apps/web/components/DeadPanel.tsx",
    "export function DeadPanel(): JSX.Element { return <aside>dead</aside>; }\n");
  put("apps/web/components/Dashboard.tsx",
    "export function Dashboard({ title }: { title: string }) {\n" +
    "  return <section><h2>{title}</h2></section>;\n" +
    "}\n");
  {
    const id = "next-entry";
    addCase(id, "framework", ["symbol", "file"], "Next.js App Router page and layout entries");
    label(id, "symbol", "apps/web/app/page.tsx#default", "live");
    label(id, "symbol", "apps/web/app/layout.tsx#default", "live");
    label(id, "symbol", "apps/web/lib/usedByPage.ts#pageHelper", "live");
    label(id, "symbol", "apps/web/components/Dashboard.tsx#Dashboard", "live");
    label(id, "symbol", "apps/web/components/DeadPanel.tsx#DeadPanel", "dead");
    label(id, "file", "apps/web/components/DeadPanel.tsx", "dead");
  }
  entryImports.unshift(`import "used-pkg";`);
  entryImports.unshift(`import { pageHelper } from "../../../apps/web/lib/usedByPage";`);
  entryUses.push("void pageHelper;");

  put("apps/web/app/page.tsx",
    "import { JsxCard } from \"../../../packages/case-jsx-component/src/Card\";\n" +
    "import { Dashboard } from \"../components/Dashboard\";\n" +
    "import { pageHelper } from \"../lib/usedByPage\";\n\n" +
    "export default function Page() {\n" +
    "  return <main><JsxCard /><Dashboard title={pageHelper} />{pageHelper}</main>;\n" +
    "}\n");

  put("apps/vite/package.json", `${JSON.stringify({
    name: "@bench/vite",
    private: true,
    type: "module",
    dependencies: { vite: "^8.0.0" },
  }, null, 2)}\n`);
  put("apps/vite/index.html",
    "<!doctype html>\n<html><body><script type=\"module\" src=\"./src/main.ts\"></script></body></html>\n");
  put("apps/vite/tsconfig.json", `${JSON.stringify({
    extends: "../../tsconfig.base.json",
    compilerOptions: { composite: true },
    include: ["src"],
  }, null, 2)}\n`);
  put("apps/vite/src/main.ts", "import { viteFeatureLive } from \"./feature\";\nvoid viteFeatureLive;\n");
  put("apps/vite/src/feature.ts", "export const viteFeatureLive = \"vite\";\n");
  put("apps/vite/src/orphan.ts", "export const viteOrphanDead = \"orphan\";\n");
  {
    const id = "vite-entry";
    addCase(id, "framework", ["symbol", "file"], "Vite index.html script keeps a module graph live");
    label(id, "symbol", "apps/vite/src/feature.ts#viteFeatureLive", "live");
    label(id, "symbol", "apps/vite/src/orphan.ts#viteOrphanDead", "dead");
    label(id, "file", "apps/vite/src/orphan.ts", "dead");
  }

  // Dependency labels -------------------------------------------------------
  {
    const id = "dependencies";
    addCase(id, "dependency", ["dep"], "manifest dependency usage: declared and imported versus declared only");
    label(id, "dep", "used-pkg", "live");
    label(id, "dep", "dead-pkg", "dead");
  }

  // Aggregator entry --------------------------------------------------------
  put("apps/web/src/index.tsx",
    [...new Set(entryImports)].join("\n") + "\n\n" +
    "export function entry() {\n" + [...new Set(entryUses)].join("\n") + "\n}\n");

  // Seeded filler: shallow barrel groups plus unreachable files -------------
  // A deep linear import chain creates O(n^2) witness paths, which is a
  // pathological input rather than a representative monorepo. Groups of 20
  // keep the graph shallow while still exercising barrels and scale.
  {
    const id = "filler";
    const total = Math.max(0, files - sources.size);
    const deadCount = Math.floor(total * 0.2);
    const liveCount = total - deadCount;
    const groupSize = 20;
    addCase(id, "scale", ["symbol", "file"], "seeded barrel groups of live modules and unreachable files for scale");
    const groupCount = Math.ceil(liveCount / groupSize);
    for (let group = 0; group < groupCount; group += 1) {
      const barrel = [];
      const imported = [];
      for (let offset = 0; offset < groupSize && group * groupSize + offset < liveCount; offset += 1) {
        const index = group * groupSize + offset;
        const path = `packages/filler/src/group-${group}/live-${index}.ts`;
        put(path,
          `export const fillerLive${index} = ${index};\n` +
          `export const fillerDead${index} = ${-index};\n`);
        barrel.push(`export { fillerLive${index} } from "./live-${index}";`);
        imported.push(`fillerLive${index}`);
        label(id, "symbol", `${path}#fillerDead${index}`, "dead");
        label(id, "symbol", `${path}#fillerLive${index}`, "live");
      }
      put(`packages/filler/src/group-${group}/index.ts`, `${barrel.join("\n")}\n`);
      entryImports.push(`import { ${imported.join(", ")} } from "../../../packages/filler/src/group-${group}/index";`);
      entryUses.push(...imported.map((name) => `void ${name};`));
    }
    for (let index = 0; index < deadCount; index += 1) {
      const path = `packages/filler/src/orphan-${index}.ts`;
      put(path, `export const fillerOrphan${index} = ${index};\n`);
      label(id, "file", path, "dead");
      label(id, "symbol", `${path}#fillerOrphan${index}`, "dead");
    }
    put("packages/filler/package.json", `${JSON.stringify({
      name: "@bench/filler", private: true, type: "module",
    }, null, 2)}\n`);
    put("apps/web/src/index.tsx",
      [...new Set(entryImports)].join("\n") + "\n\n" +
      "export function entry() {\n" + [...new Set(entryUses)].join("\n") + "\n}\n");
  }

  // Emit sorted files -------------------------------------------------------
  const paths = [...sources.keys()].sort();
  for (const path of paths) {
    const absolute = join(target, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, sources.get(path));
  }
  const truth = {
    schemaVersion: "2.0",
    seed,
    requestedFiles: files,
    sourceFiles: paths.length,
    delta: {
      symbol: "apps/web/components/Dashboard.tsx#Dashboard",
      file: "apps/web/components/Dashboard.tsx",
      edit: "apps/web/app/page.tsx",
    },
    cases: cases.sort((a, b) => a.id.localeCompare(b.id)),
    items: items.sort((a, b) =>
      a.case.localeCompare(b.case) ||
      a.unit.localeCompare(b.unit) ||
      a.key.localeCompare(b.key) ||
      a.label.localeCompare(b.label)),
  };
  writeFileSync(join(target, "truth.json"), `${JSON.stringify(truth, null, 2)}\n`);
  writeFileSync(join(target, "benchmarks.json"), `${JSON.stringify({
    generator: "benchmarks/lib/generate.mjs",
    schemaVersion: truth.schemaVersion,
    seed,
    requestedFiles: files,
    sourceFiles: paths.length,
    packages: paths.filter((p) => p.endsWith("/package.json")).length,
    labeledItems: items.length,
  }, null, 2)}\n`);
  return { target, sourceFiles: paths.length, labeledItems: items.length };
}

/**
 * Zero-control corpus: only live items, no planted dead code. Every finding a
 * tool reports on this fixture is a false positive by construction.
 */
export function generateClean({ out, seed = 42, files = 100 }) {
  const target = resolve(out);
  rmSync(target, { recursive: true, force: true });
  const sources = new Map();
  const items = [];
  function put(path, text) { sources.set(path, text.endsWith("\n") ? text : `${text}\n`); }

  put("package.json", `${JSON.stringify({
    name: "bench-clean-control", private: true, type: "module", workspaces: ["apps/*", "packages/*"],
  }, null, 2)}\n`);
  put("tsconfig.json", `${JSON.stringify({
    compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "es2022", strict: true, skipLibCheck: true },
    include: ["apps/**/*", "packages/**/*"],
    exclude: ["node_modules"],
  }, null, 2)}\n`);
  put(".gitignore", "node_modules\n.shrike\n.fallow\n.knip\n");
  put("apps/web/package.json", `${JSON.stringify({
    name: "@bench/clean-web", private: true, type: "module", main: "./src/index.ts", exports: { ".": "./src/index.ts" },
  }, null, 2)}\n`);
  put("packages/clean/package.json", `${JSON.stringify({
    name: "@bench/clean", private: true, type: "module", exports: { ".": "./src/live-0.ts" },
  }, null, 2)}\n`);

  const count = Math.max(1, files);
  let previous = null;
  for (let index = 0; index < count; index += 1) {
    const path = `packages/clean/src/live-${index}.ts`;
    const prior = previous === null ? "" : `import { cleanLive${previous} } from "./live-${previous}";\nvoid cleanLive${previous};\n`;
    put(path, `${prior}export const cleanLive${index} = ${index};\n`);
    items.push({ case: "clean", unit: "symbol", key: `${path}#cleanLive${index}`, label: "live" });
    previous = index;
  }
  put("apps/web/src/index.ts",
    `import { cleanLive${previous} } from "../../../packages/clean/src/live-${previous}";\n` +
    `export function entry() { void cleanLive${previous}; }\n`);

  const paths = [...sources.keys()].sort();
  for (const path of paths) {
    const absolute = join(target, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, sources.get(path));
  }
  const truth = {
    schemaVersion: "2.0", seed, clean: true, sourceFiles: paths.length,
    cases: [{ id: "clean", category: "zero-control", scope: ["symbol", "file", "dep"], description: "all-live control; any finding is a false positive" }],
    items: items.sort((a, b) => a.key.localeCompare(b.key)),
  };
  writeFileSync(join(target, "truth.json"), `${JSON.stringify(truth, null, 2)}\n`);
  return { target, sourceFiles: paths.length, labeledItems: items.length };
}

/** Recursively collect relative file paths, sorted, for determinism checks. */
export function listFiles(root, prefix = "") {
  const result = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) result.push(...listFiles(root, path));
    else result.push(path);
  }
  return result;
}

export function fileDigest(root) {
  const hash = createHash("sha256");
  for (const path of listFiles(root)) {
    hash.update(path);
    hash.update(readFileSync(join(root, path)));
  }
  return hash.digest("hex");
}

if (process.argv[1] && import.meta.url === `file://${resolve(process.argv[1])}`) {
  const flags = parseFlags(process.argv.slice(2));
  const out = flags.out ?? "benchmarks/.work/corpus";
  const seed = Number(flags.seed ?? "42");
  const files = Number(flags.files ?? "1000");
  const result = flags.clean
    ? generateClean({ out, seed, files })
    : generate({ out, seed, files });
  console.log(`generated ${result.sourceFiles} source files, ${result.labeledItems} labels${flags.clean ? " (zero-control)" : ""} at ${result.target}`);
}
