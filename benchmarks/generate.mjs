#!/usr/bin/env node
/**
 * Deterministic synthetic repository generator: no dependencies.
 *
 * The layout mirrors a TypeScript/React monorepo: workspace packages with
 * nested conditional `exports`, package `#internal` imports, `tsconfig`
 * `extends`/`references`, barrel chains, classes, generics, multi-declarator
 * exports, shadowed locals, and UTF-8 trivia. `truth.json` records exactly
 * which symbols are planted dead so precision and recall can be scored.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}
const target = resolve(flag("out", "benchmarks/.work/repo"));
const files = Math.max(1, Number(flag("files", "10000")));
const seed = Number(flag("seed", "42"));
const deadRatio = Math.min(1, Math.max(0, Number(flag("dead-ratio", "0.2"))));
const requestedPackages = Math.max(1, Math.min(64, Number(flag("packages", "8"))));
let state = seed >>> 0;
function random() {
  state = (state * 1664525 + 1013904223) >>> 0;
  return state / 0x100000000;
}
function write(path, text) {
  mkdirSync(join(target, dirname(path)), { recursive: true });
  writeFileSync(join(target, path), text);
}
function json(path, value) {
  write(path, `${JSON.stringify(value, null, 2)}\n`);
}

// Every package owns one barrel and one internal helper. The app owns five
// source files and the UI package owns one component. Keep the requested file
// count exact by subtracting that fixed surface before planting modules.
const fixedFiles = 6;
const maxPackages = Math.max(1, Math.floor((files - fixedFiles) / 3));
const packageCount = Math.min(requestedPackages, maxPackages);
const packageDirs = Array.from({ length: packageCount }, (_, index) => {
  if (index === 0) return "packages/ui";
  if (index === 1) return "packages/core";
  return `packages/pkg-${index}`;
});
const packageNames = packageCount === 1
  ? ["@bench/ui"]
  : ["@bench/ui", "@bench/core", ...packageDirs.slice(2).map((_, index) => `@bench/pkg-${index + 2}`)];

const moduleFiles = Math.max(0, files - (fixedFiles + packageCount * 2));
let deadFiles = Math.floor(moduleFiles * deadRatio);
let liveModules = moduleFiles - deadFiles;
if (liveModules < packageCount) {
  liveModules = Math.min(moduleFiles, packageCount);
  deadFiles = moduleFiles - liveModules;
}
const liveByPackage = Array.from({ length: packageCount }, () => 0);
for (let index = 0; index < liveModules; index += 1) {
  liveByPackage[index % packageCount] += 1;
}
const deadByPackage = Array.from({ length: packageCount }, () => 0);
for (let index = 0; index < deadFiles; index += 1) {
  deadByPackage[index % packageCount] += 1;
}

json("package.json", {
  name: "bench-repo",
  private: true,
  type: "module",
  workspaces: ["apps/*", "packages/*"],
});
write(".gitignore", "node_modules\n.shrike\n");
json("tsconfig.base.json", {
  compilerOptions: {
    module: "esnext",
    moduleResolution: "bundler",
    strict: true,
    target: "es2022",
  },
});
json("tsconfig.json", {
  extends: "./tsconfig.base.json",
  files: [],
  references: packageDirs.map((directory) => ({ path: `./${directory}` })),
});

const truth = {
  schemaVersion: "1.0",
  seed,
  requestedFiles: files,
  packages: packageNames,
  liveSymbols: [],
  unusedSymbols: [],
  unreachableSymbols: [],
  unreachableFiles: [],
  traps: [],
  delta: {
    symbol: "apps/web/components/Dashboard.tsx#Dashboard",
    file: "apps/web/components/Dashboard.tsx",
  },
};

for (let index = 0; index < packageCount; index += 1) {
  const directory = packageDirs[index];
  const name = packageNames[index];
  const dependencies = index === 0 ? { react: "^19.1.0" } : {};
  json(`${directory}/package.json`, {
    name,
    private: true,
    type: "module",
    exports: {
      ".": {
        types: "./dist/index.d.ts",
        import: "./dist/index.js",
      },
    },
    imports: {
      "#internal/*": "./src/internal/*.ts",
    },
    ...(Object.keys(dependencies).length > 0 ? { dependencies } : {}),
  });
  json(`${directory}/tsconfig.json`, {
    extends: "../../tsconfig.base.json",
    compilerOptions: {
      composite: true,
      rootDir: "src",
    },
    include: ["src"],
  });
  write(
    `${directory}/src/internal/helper.ts`,
    "export function helperValue(): number {\n  return 42;\n}\n",
  );
}

json("apps/web/package.json", {
  name: "@bench/web",
  private: true,
  type: "module",
  dependencies: {
    next: "^16.0.0",
    react: "^19.1.0",
    "react-dom": "^19.1.0",
    ...Object.fromEntries(packageNames.map((name) => [name, "workspace:*"])),
  },
  imports: {
    "#internal/*": "./src/internal/*.ts",
  },
});
json("apps/web/tsconfig.json", {
  extends: "../../tsconfig.base.json",
  compilerOptions: {
    composite: true,
    jsx: "preserve",
    paths: {
      "@/*": ["./src/*"],
    },
  },
  include: ["app", "src", "components"],
  references: packageDirs.map((directory) => ({ path: `../../${directory}` })),
});

write(
  "apps/web/src/internal/format.ts",
  "export function formatTitle(value: string): string {\n  return value.trim();\n}\n",
);
write(
  "apps/web/src/lib/labels.ts",
  "export const pageLabel = \"Benchmark dashboard\";\n",
);
write(
  "packages/ui/src/Card.tsx",
  'import { helperValue } from "./internal/helper";\n\n' +
    "interface CardProps {\n" +
    "  readonly title: string;\n" +
    '  readonly tone?: "neutral" | "accent";\n' +
    "}\n\n" +
    'export function Card({ title, tone = "neutral" }: CardProps) {\n' +
    "  return <article data-tone={tone} data-size={helperValue()}>{title}</article>;\n" +
    "}\n",
);
truth.traps.push(
  "packages/ui/src/Card.tsx#Card",
  "packages/ui/src/internal/helper.ts#helperValue",
  "apps/web/components/Dashboard.tsx#Dashboard",
  "apps/web/src/internal/format.ts#formatTitle",
  "apps/web/src/lib/labels.ts#pageLabel",
);

for (let index = 0; index < packageCount; index += 1) {
  const directory = packageDirs[index];
  const live = liveByPackage[index];
  const dead = deadByPackage[index];
  const barrel = [];
  if (index === 0) {
    barrel.push('export { Card } from "./Card";');
    truth.liveSymbols.push("packages/ui/src/Card.tsx#Card");
  }
  for (let local = 0; local < live; local += 1) {
    const path = `${directory}/src/feature-${local}.ts`;
    const left = local * 2 + 1;
    const right = local * 2 + 2;
    const children = [left, right].filter((child) => child < live);
    const childImports = children
      .map((child) => `import { liveFeature${child} } from "./feature-${child}";\n`)
      .join("");
    const helperLine = "  const helper = helperValue();";
    const childLines = children.length === 0
      ? ""
      : children.map((child) => `  const child${child} = liveFeature${child}(picked);`).join("\n") + "\n";
    const result = "`" + ["${picked}", "${helper}", ...children.map((child) => "${child" + child + "}")].join(":") + "`";
    const liveLimit = 10 + Math.floor(random() * 40);
    const unusedLimit = 20 + Math.floor(random() * 40);
    write(
      path,
      `// Synthetic module ${index}/${local}: café, 日本語, and emoji stay in comments.\n` +
        `${childImports}` +
        'import { helperValue } from "./internal/helper";\n\n' +
        "interface Selection {\n" +
        "  readonly label: string;\n" +
        "  readonly weight: number;\n" +
        "}\n\n" +
        "class Selector {\n" +
        "  private readonly fallback: string;\n\n" +
        "  constructor(fallback: string) {\n" +
        "    this.fallback = fallback;\n" +
        "  }\n\n" +
        "  pick(items: readonly string[]): string {\n" +
        "    return items.length === 0 ? this.fallback : items[0];\n" +
        "  }\n" +
        "}\n\n" +
        "function widen<T>(value: T): T {\n" +
        "  return value;\n" +
        "}\n\n" +
        `export const LIVE_LIMIT_${local} = ${liveLimit}, UNUSED_LIMIT_${local} = ${unusedLimit};\n\n` +
        `export function liveFeature${local}(input: string = "seed"): string {\n` +
        "  const selector = new Selector(\"fallback\");\n" +
        "  const initial: Selection = { label: input, weight: 1 };\n" +
        "  const values = [widen(initial.label), \"stable\", \"café\"];\n" +
        "  {\n" +
        "    const values = [\"shadowed\"];\n" +
        "    void values;\n" +
        "  }\n" +
        "  const picked = selector.pick(values);\n" +
        `  void LIVE_LIMIT_${local};\n` +
        `${helperLine}\n` +
        `${childLines}` +
        `  return ${result};\n` +
        "}\n\n" +
        `export function unusedFeature${local}(): string {\n` +
        `  return "unused-${local}";\n` +
        "}\n",
    );
    truth.unusedSymbols.push(
      `${path}#unusedFeature${local}`,
      `${path}#UNUSED_LIMIT_${local}`,
    );
    truth.liveSymbols.push(`${path}#liveFeature${local}`);
  }
  for (const local of new Set([0, Math.min(3, live - 1), live - 1])) {
    if (live > 0) barrel.push(`export { liveFeature${local} } from "./feature-${local}";`);
  }
  for (let deadIndex = 0; deadIndex < dead; deadIndex += 1) {
    const deadName = `${directory}/src/dead-${deadIndex}.ts`;
    write(
      deadName,
      `// Synthetic unreachable module: café and 日本語.\n` +
        `export const deadValue${deadIndex} = ${deadIndex};\n\n` +
        `export function deadHelper${deadIndex}(): string {\n` +
        `  return "dead-${deadIndex}";\n` +
        "}\n",
    );
    truth.unreachableFiles.push(deadName);
    truth.unreachableSymbols.push(
      `${deadName}#deadValue${deadIndex}`,
      `${deadName}#deadHelper${deadIndex}`,
    );
  }
  write(`${directory}/src/index.ts`, `${[...new Set(barrel)].join("\n")}\n`);
}

const imports = [];
const rendered = [];
for (let index = 0; index < packageCount; index += 1) {
  const name = packageNames[index];
  const live = liveByPackage[index];
  const names = [];
  if (index === 0) names.push("Card");
  if (live > 0) {
    for (const local of new Set([0, Math.min(3, live - 1), live - 1])) {
      names.push(`liveFeature${local} as pkg${index}Feature${local}`);
    }
  }
  if (names.length === 0) continue;
  imports.push(`import { ${names.join(", ")} } from "${name}";`);
  if (index === 0) rendered.push("<Card title={pageLabel} />");
  for (const local of new Set([0, Math.min(3, live - 1), live - 1])) {
    if (local >= live) continue;
    rendered.push(`<span>{pkg${index}Feature${local}()}</span>`);
  }
}
write(
  "apps/web/app/page.tsx",
  `${imports.join("\n")}\n` +
    'import { formatTitle } from "#internal/format";\n' +
    'import { pageLabel } from "@/lib/labels";\n' +
    'import { Dashboard } from "../components/Dashboard";\n\n' +
    "export default function Page() {\n" +
    "  return (\n" +
    "    <main>\n" +
    "      <h1>{formatTitle(pageLabel)}</h1>\n" +
    `      ${rendered.join("\n      ")}\n` +
    "      <Dashboard title={pageLabel} />\n" +
    "    </main>\n" +
    "  );\n" +
    "}\n",
);
write(
  "apps/web/app/layout.tsx",
  "export default function Layout({ children }: { children: React.ReactNode }) {\n" +
    '  return <html lang="en"><body>{children}</body></html>;\n' +
    "}\n",
);
write(
  "apps/web/components/Dashboard.tsx",
  "interface DashboardProps {\n" +
    "  readonly title: string;\n" +
    "}\n\n" +
    "export function Dashboard({ title }: DashboardProps) {\n" +
    "  return <section><h2>{title}</h2></section>;\n" +
    "}\n",
);
truth.traps.push(
  "apps/web/app/page.tsx#default",
  "apps/web/app/layout.tsx#default",
);

truth.unusedSymbols.push(...truth.unreachableSymbols);
write("truth.json", `${JSON.stringify(truth, null, 2)}\n`);
json("benchmarks.json", {
  files,
  sourceFiles: fixedFiles + packageCount * 2 + liveModules + deadFiles,
  seed,
  deadRatio,
  packages: packageCount,
  liveModules,
  deadFiles,
});
const sourceFiles = fixedFiles + packageCount * 2 + liveModules + deadFiles;
console.log(
  `generated ${sourceFiles} source files (${liveModules} live modules, ${deadFiles} dead files) at ${target}`,
);
