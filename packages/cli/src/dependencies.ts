import { existsSync, readFileSync, readdirSync, readlinkSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { requestEngine } from "./engine.ts";
import { compareText } from "./report/format.ts";
import type { PackageJson, PackageManifest } from "@shrike/protocol";

export type { PackageJson, PackageManifest };

/**
 * Dependency hygiene findings.
 *
 * Shrike's core product is the verified deletion of dead source. Dependencies
 * are a separate question: a package can be unused even when every source file
 * imports something. This module answers that question conservatively.
 *
 * A dependency is reported only when it is not:
 *   - imported by any analyzed module in its package,
 *   - invoked by a package script or `bin` name,
 *   - referenced by a recognized tool config (eslint, postcss, tailwind, ...),
 *   - a peer/optional dependency or a local workspace protocol dependency,
 *   - a `@types/*` package (compiler context is not import evidence).
 *
 * Anything the analysis cannot prove is left alone. The report is an aid, not
 * a deletion plan; `shrike prune` never removes dependencies.
 */

export interface SnapshotModule {
  path: string;
  specifiers: string[];
  /** Specifiers the resolver classified as external packages. */
  external?: string[];
  /** Module specifiers referenced from type positions only. */
  typeRefs?: string[];
}

export interface SnapshotFile {
  path: string;
  generated?: boolean;
  parseStatus?: string;
}

export interface SnapshotEntry {
  symbol: string;
  framework: string;
}

export interface SnapshotSymbol {
  key: string;
  kind?: string;
}

export interface SnapshotLike {
  /** File records, or bare paths when the caller already has them. */
  files?: Array<SnapshotFile | string>;
  /** Generated file paths, when the caller supplies them separately. */
  generatedFiles?: string[];
  /** Paths that failed to parse, when the caller supplies them separately. */
  unparsedFiles?: string[];
  modules?: SnapshotModule[];
  entries?: SnapshotEntry[];
  /** Symbol keys reachable from an entry. */
  live?: string[];
  /** Symbol records, used to distinguish a dead module from an unparsed one. */
  symbols?: SnapshotSymbol[];
  /** Module symbol keys, when the caller supplies them without full records. */
  moduleKeys?: string[];
  /** Dynamic or unresolved accesses that make a package scope incomplete. */
  unknowns?: Array<{ file?: string; package?: string | null }>;
}

export type DependencyKind =
  | "dependencies"
  | "devDependencies"
  | "optionalDependencies"
  | "peerDependencies";

export interface UnusedDependency {
  name: string;
  kind: DependencyKind;
  /** Declared semver range from the manifest. */
  version: string;
  reason: string;
}

/**
 * A dependency declared in the wrong manifest section. `targetKind` is the
 * section the evidence says it belongs in. A move never removes the package.
 */
export interface MisplacedDependency {
  name: string;
  kind: "dependencies" | "devDependencies";
  targetKind: "dependencies" | "devDependencies";
  /** Declared semver range from the manifest. */
  version: string;
  reason: string;
}

export interface UnlistedDependency {
  name: string;
  importedBy: string[];
  specifiers: string[];
}

export interface PackageDependencyReport {
  name: string;
  directory: string;
  unused: UnusedDependency[];
  misplaced: MisplacedDependency[];
  unlisted: UnlistedDependency[];
  /** Packages imported directly but provided by a declared dependency. */
  transitive: UnlistedDependency[];
  counts: {
    dependencies: number;
    devDependencies: number;
    used: number;
  };
}

export interface DependencyReport {
  packages: PackageDependencyReport[];
  summary: {
    packages: number;
    unused: number;
    misplaced: number;
    unlisted: number;
    transitive: number;
    unusedByKind: Record<DependencyKind, number>;
  };
}

/**
 * Discover package manifests through the engine instead of walking the
 * repository in JavaScript. The walk is bounded and sorted in Rust, and the
 * parsed JSON crosses the protocol once.
 */
export async function loadPackageManifests(root: string): Promise<PackageManifest[]> {
  const result = await requestEngine<{ packages?: PackageManifest[] }>("manifests", { root });
  return Array.isArray(result.packages) ? result.packages : [];
}

interface PackageContext {
  name: string;
  directory: string;
  json: PackageJson;
  configFiles: string[];
  modules: SnapshotModule[];
  directModules: Set<string>;
  frameworks: Set<string>;
  hasUnknown: boolean;
}

const DEPENDENCY_KINDS: DependencyKind[] = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  ".next",
  ".shrike",
  "dist",
  "build",
  "out",
  "coverage",
  ".turbo",
  ".vercel",
  "vendor",
]);

/**
 * `coverage` names both generated reports and, rarely, a workspace package.
 * A report has no manifest; a package does. Other output names stay pruned
 * even with a manifest because published build output carries one.
 */
function isIgnoredDirectory(root: string, path: string, name: string): boolean {
  if (!IGNORED_DIRECTORIES.has(name)) return false;
  if (name !== "coverage") return true;
  return !existsSync(join(root, path, "package.json"));
}

// Standalone examples and shared test infrastructure are executed directly or
// belong to a nested package. Their imports are not the parent package's
// dependency declarations.
const STANDALONE_PREFIXES = [
  "examples/",
  "example/",
  "demo/",
  "playground/",
  "playgrounds/",
  "benchmarks/",
  "jest/",
  ".storybook/",
];

function isTestPath(path: string, lower: string = path.toLowerCase()): boolean {
  return lower.includes(".test.")
    || lower.includes(".spec.")
    || lower.includes("__tests__/")
    || lower.includes("/tests/")
    || lower.includes("/test/")
    || lower.startsWith("tests/")
    || lower.startsWith("test/")
    || lower.startsWith("cypress/")
    || lower.startsWith("e2e/");
}

function isStoryOrFixturePath(path: string, lower: string = path.toLowerCase()): boolean {
  return lower.includes(".stories.")
    || lower.includes(".story.")
    || lower.includes("__fixtures__/")
    || lower.includes("/fixtures/")
    || lower.startsWith("fixtures/")
    || lower.includes("/testdata/")
    || lower.startsWith("testdata/");
}

/**
 * A module is development-only when it is a test, story, fixture, example,
 * benchmark, or tooling config. Everything else is production source for the
 * dependency-section boundary. Config files run at build time, so importing
 * `eslint` from `eslint.config.mjs` is not a reason to promote it.
 */
function isDevelopmentModule(path: string, config: boolean = isConfigFile(path)): boolean {
  const lower = path.toLowerCase();
  return isTestPath(path, lower)
    || isStoryOrFixturePath(path, lower)
    || config
    || STANDALONE_PREFIXES.some((prefix) => path.startsWith(prefix));
}

const CONFIG_FILE = /(^|\/)(?:[^/]*\.conf(?:ig)?\.(?:[cm]?[jt]sx?|json)|gatsby-(?:config|node|browser|ssr|shared)\.[cm]?[jt]s|\.(?:eslintrc|prettierrc|babelrc|commitlintrc|lintstagedrc|stylelintrc|swcrc|npmrc)(?:\.[cm]?[jt]sx?|\.json)?|eslint\.config\.[cm]?[jt]s|tsconfig(?:\.[^/]*)?\.json|jsconfig\.json|pnpm-workspace\.yaml|turbo\.json|biome\.jsonc?|renovate\.json|nx\.json|lerna\.json)$/;

// Every name the pattern accepts contains one of these markers. Most source
// files do not, so the cheap basename check avoids the full regex.
const CONFIG_BASENAMES = new Set([
  "turbo.json", "biome.json", "biome.jsonc", "renovate.json", "nx.json",
  "lerna.json", "pnpm-workspace.yaml",
]);

function isConfigName(name: string): boolean {
  if (
    !name.includes("conf")
    && !name.includes("rc")
    && !name.startsWith("gatsby-")
    && !CONFIG_BASENAMES.has(name)
  ) {
    return false;
  }
  return CONFIG_FILE.test(name);
}

function isConfigFile(path: string): boolean {
  const slash = path.lastIndexOf("/");
  return isConfigName(slash < 0 ? path : path.slice(slash + 1));
}

const ASSET_EXTENSION = /\.(?:css|scss|sass|less|styl|svg|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|pdf|wasm)$/i;

const NODE_BUILTINS = new Set([
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console",
  "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain",
  "events", "fs", "http", "http2", "https", "inspector", "module", "net",
  "os", "path", "perf_hooks", "process", "punycode", "querystring",
  "readline", "repl", "stream", "string_decoder", "sys", "timers", "tls",
  "trace_events", "tty", "url", "util", "v8", "vm", "wasi", "worker_threads",
  "zlib", "test",
]);

// The analyzer itself is provided by the runner. A project's Shrike config may
// import the tool's types without declaring the tool as a package dependency.
const TOOL_PACKAGES = new Set(["getshrike", "shrike", "@shrike/cli"]);

// Ecosystem requirements that cannot be read from an installed manifest (the
// repository may not have been installed, or the dependency may be a peer).
// These are conservative: they only suppress findings, never create them.
const KNOWN_REQUIREMENTS: Record<string, string[]> = {
  "@mui/material": ["@emotion/react", "@emotion/styled"],
  "@swc/jest": ["@swc/core"],
  "@swc-node/register": ["@swc/core"],
  "jotai-optics": ["optics-ts"],
  "tailwindcss": ["postcss"],
};

// A framework entry proves the package is part of the runtime even when no
// module imports it directly (JSX transforms, router conventions, CLI-loaded
// files). These only suppress findings for packages that are declared.
const FRAMEWORK_PACKAGES: Record<string, string[]> = {
  "next-app": ["next", "react", "react-dom"],
  "next-pages": ["next", "react", "react-dom"],
  react: ["react"],
  remix: ["@remix-run/react", "react", "react-dom"],
  tanstack: ["@tanstack/react-router", "react", "react-dom"],
  expo: ["expo", "expo-router", "react", "react-native"],
  sveltekit: ["@sveltejs/kit", "svelte"],
  astro: ["astro"],
  nuxt: ["nuxt", "vue"],
  gatsby: ["gatsby", "react", "react-dom"],
};

function readPackageJson(directory: string): PackageJson | null {
  return readPackageJsonFile(join(directory, "package.json"), null);
}

/**
 * Read and cache a manifest by absolute path. Workspace packages share the
 * hoisted root tree, so a per-path cache parses each installed manifest once
 * instead of once per importing package.
 */
function readPackageJsonFile(
  path: string,
  cache: ScanCache | null,
): PackageJson | null {
  const cached = cache?.packageFiles.get(path);
  if (cached !== undefined) return cached;
  let result: PackageJson | null = null;
  if (existsSync(path)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        result = parsed as PackageJson;
      }
    } catch {
      // A missing or malformed manifest cannot prove a requirement.
    }
  }
  cache?.packageFiles.set(path, result);
  return result;
}

function discoverPackageDirectories(root: string, cache: ScanCache): string[] {
  const directories = new Set<string>();
  const rootEntries = readdirCached(root, "", cache);
  if (rootEntries.some((entry) => entry.name === "package.json" && entry.isFile())) {
    directories.add("");
  }
  const walk = (directory: string, depth: number): void => {
    if (depth > 3) return;
    const entries = readdirCached(root, directory, cache);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) {
        continue;
      }
      const relative = directory === "" ? entry.name : `${directory}/${entry.name}`;
      if (isIgnoredDirectory(root, relative, entry.name)) continue;
      const childEntries = readdirCached(root, relative, cache);
      if (childEntries.some((child) => child.name === "package.json" && child.isFile())) {
        directories.add(relative);
        // A workspace package normally owns its subtree; keep descending only
        // one level so nested examples are still found without walking the
        // whole repository.
      }
      walk(relative, depth + 1);
    }
  };
  walk("", 0);
  return [...directories].sort((a, b) => a.length - b.length || compareText(a, b));
}

const EXTERNAL_URL_SCHEME = /^(?:https?:|data:|virtual:|node:|jsr:|npm:|bun:|file:)/;

function packageNameOf(
  specifier: string,
  declaredNames?: { has(name: string): boolean },
): string | null {
  if (specifier.startsWith(".") || specifier.startsWith("/")) return null;
  if (specifier.startsWith("@/") || specifier.startsWith("~/") || specifier.startsWith("#")) return null;
  if (EXTERNAL_URL_SCHEME.test(specifier)) return null;
  if (ASSET_EXTENSION.test(specifier)) return null;
  let name: string | null;
  if (specifier.startsWith("@")) {
    const slash = specifier.indexOf("/");
    if (slash < 0) {
      name = null;
    } else {
      const second = specifier.indexOf("/", slash + 1);
      name = second < 0 ? specifier : specifier.slice(0, second);
    }
  } else {
    const slash = specifier.indexOf("/");
    name = slash < 0 ? specifier : specifier.slice(0, slash);
  }
  // npm package names are normally lowercase. Legacy packages with mixed case
  // (`JSONStream`) still count when declared in package.json, while
  // undeclared capitalized aliases (`YAML`, `Files`) are ignored.
  if (!name) return null;
  if (name !== name.toLowerCase() && !declaredNames?.has(name)) return null;
  return name;
}

function isBuiltin(name: string): boolean {
  return NODE_BUILTINS.has(name.replace(/^node:/, ""));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shellTokens(command: string): string[] {
  return command
    .split(/[\s;&|(){}[\]<>]+/)
    .map((token) => token.trim().replace(/^['"]|['"]$/g, ""))
    .map((token) => token.replace(/^--?[^=]+=/, ""))
    .filter((token) => token.length > 0);
}

/** Per-scan caches for filesystem evidence. Dependency analysis reads the same
 * manifests and config files once per declared package, so memoizing them is
 * the difference between a few hundred file reads and a few thousand. */
interface PackageSurfaces {
  shell: string[];
  css: string[];
  configs: string[];
  markup: string[];
}

interface ScanCache {
  texts: Map<string, string | null>;
  manifests: Map<string, PackageJson | null>;
  packageFiles: Map<string, PackageJson | null>;
  bins: Map<string, string[]>;
  binLinks: Map<string, Map<string, string>>;
  binPackages: Map<string, Map<string, string[]>>;
  nodeModuleIndexes: Map<string, Set<string>>;
  dirents: Map<string, Dirent[]>;
  pnpmIndexes: Map<string, Map<string, string[]>>;
  surfaces: Map<string, PackageSurfaces>;
  extraToolFiles: Map<string, string[]>;
  primed: PrimedEvidence | null;
}

/**
 * A repository walk that the host can run while the engine analyzes the same
 * tree. Dependency evidence (directory listings and per-path flags) does not
 * depend on the engine response, so paying for the walk here hides it behind
 * the engine roundtrip instead of adding it afterwards.
 */
interface PrimedEvidence {
  /** Every file the walk visited, including hidden tool and hook files. */
  files: string[];
  known: Set<string>;
  configs: Set<string>;
  development: Set<string>;
}

function newScanCache(): ScanCache {
  return {
    texts: new Map(),
    manifests: new Map(),
    packageFiles: new Map(),
    bins: new Map(),
    binLinks: new Map(),
    binPackages: new Map(),
    nodeModuleIndexes: new Map(),
    dirents: new Map(),
    pnpmIndexes: new Map(),
    surfaces: new Map(),
    extraToolFiles: new Map(),
    primed: null,
  };
}

const PRIMED_HIDDEN_DIRS = new Set([".storybook", ".vitepress", ".husky"]);
const PRIMED_TOOL_DIRS = new Set(["jest", ".storybook", ".vitepress"]);

/**
 * Walk the repository once for dependency evidence while the engine analyzes
 * the same tree. Directory listings are cached for the package-surface,
 * hidden-tool, and config walks; per-path config and development flags are
 * computed once instead of once per package.
 *
 * The cached listings are a superset of what the later walks visit, so each
 * walker still makes its own decisions and filters; missing directories fall
 * back to a normal read. An unreadable directory is treated as empty, just
 * like the later walks.
 */
export function primeDependencyEvidence(root: string): ScanCache {
  const cache = newScanCache();
  const files: string[] = [];
  const walk = (relative: string, mode: "normal" | "tool" | "hooks"): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    cache.dirents.set(relative, entries);
    for (const entry of entries) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (mode === "hooks") {
          if (entry.name === "_") continue;
        } else if (mode === "tool") {
          if (IGNORED_TOOL_CACHE_DIRS.has(entry.name)) continue;
        } else {
          if (isIgnoredDirectory(root, path, entry.name)) continue;
          if (entry.name.startsWith(".") && !PRIMED_HIDDEN_DIRS.has(entry.name)) continue;
        }
        walk(path, PRIMED_TOOL_DIRS.has(entry.name) ? "tool" : mode === "hooks" ? "hooks" : "normal");
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
  };
  walk("", "normal");
  files.sort();

  const configs = new Set<string>();
  const development = new Set<string>();
  for (const path of files) {
    const config = isConfigFile(path);
    if (config) configs.add(path);
    if (isDevelopmentModule(path, config)) development.add(path);
  }
  cache.primed = { files, known: new Set(files), configs, development };
  return cache;
}

/**
 * Whether a directory exists, answered from prefetched listings when possible.
 * A missing parent listing falls back to a stat so pruned trees stay correct.
 */
function directoryExists(root: string, relative: string, cache: ScanCache): boolean {
  if (cache.primed !== null) {
    if (cache.dirents.has(relative)) return true;
    const slash = relative.lastIndexOf("/");
    const parent = slash < 0 ? "" : relative.slice(0, slash);
    const name = slash < 0 ? relative : relative.slice(slash + 1);
    const entries = cache.dirents.get(parent);
    if (entries !== undefined) {
      return entries.some((entry) => entry.name === name && entry.isDirectory());
    }
  }
  return existsSync(join(root, relative));
}

/** Directory listings shared by the package, config, and source walks. */
function readdirCached(root: string, directory: string, cache: ScanCache): Dirent[] {
  const cached = cache.dirents.get(directory);
  if (cached) return cached;
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(join(root, directory), { withFileTypes: true });
  } catch {
    // A missing or unreadable directory has no entries.
  }
  cache.dirents.set(directory, entries);
  return entries;
}

function readTextCached(root: string, file: string, cache: ScanCache): string | null {
  const cached = cache.texts.get(file);
  if (cached !== undefined) return cached;
  let text: string | null = null;
  try {
    text = readFileSync(join(root, file), "utf8");
  } catch {
    // An unreadable file stays null so repeated lookups do not retry.
  }
  cache.texts.set(file, text);
  return text;
}

/**
 * Executable name -> link target for one `node_modules/.bin` directory.
 *
 * The cache is keyed by the bin directory itself, not the package directory.
 * Every workspace package falls back to the hoisted root bin directory, so a
 * per-package key rereads and relinks the same root entries once per package.
 */
function binLinks(binDir: string, cache: ScanCache): Map<string, string> {
  const cached = cache.binLinks.get(binDir);
  if (cached) return cached;
  const links = new Map<string, string>();
  if (existsSync(binDir)) {
    try {
      for (const entry of readdirSync(binDir)) {
        try {
          links.set(entry, readlinkSync(join(binDir, entry)).replace(/\\/g, "/"));
        } catch {
          // A dangling link cannot attribute a binary.
        }
      }
    } catch {
      // An unreadable bin directory cannot prove a binary name.
    }
  }
  cache.binLinks.set(binDir, links);
  return links;
}

/** Resolve the package a `node_modules/.bin` link points at. */
function binTargetPackage(target: string): string | null {
  const marker = target.lastIndexOf("/node_modules/");
  const rest = marker >= 0
    ? target.slice(marker + "/node_modules/".length)
    : target.replace(/^(?:\.\.?\/)+/, "");
  if (rest.startsWith(".bin/") || rest.startsWith(".pnpm/")) return null;
  const parts = rest.split("/");
  const first = parts[0];
  if (!first) return null;
  if (first.startsWith("@")) return parts[1] ? `${first}/${parts[1]}` : null;
  return first;
}

/**
 * Binary names per package for one `node_modules/.bin` directory.
 *
 * The dependency pass asks for the binaries of every declared package in every
 * workspace context. Re-scanning every link for each question is quadratic;
 * grouping the links once by the package their target belongs to makes it a
 * lookup. Link order is preserved.
 */
function binPackages(binDir: string, cache: ScanCache): Map<string, string[]> {
  const cached = cache.binPackages.get(binDir);
  if (cached) return cached;
  const packages = new Map<string, string[]>();
  for (const [entry, target] of binLinks(binDir, cache)) {
    const name = binTargetPackage(target);
    if (!name) continue;
    const list = packages.get(name);
    if (list) list.push(entry);
    else packages.set(name, [entry]);
  }
  cache.binPackages.set(binDir, packages);
  return packages;
}

function binNames(
  root: string,
  directory: string,
  packageName: string,
  cache: ScanCache,
): string[] {
  const key = `${directory}\0${packageName}`;
  const cached = cache.bins.get(key);
  if (cached) return cached;
  const json = installedPackageJson(root, directory, packageName, cache);
  const output: string[] = [];
  if (json) {
    if (typeof json.bin === "string") {
      output.push(packageName.split("/").pop() ?? packageName);
    } else if (json.bin && typeof json.bin === "object") {
      output.push(...Object.keys(json.bin));
    }
  }
  // pnpm exposes executables through `.bin` even when the package manifest is
  // not reachable from a direct `node_modules/<name>` path. Read the link
  // target to attribute the binary to the package that provides it.
  const seen = new Set<string>();
  for (const nodeModules of [
    join(root, directory, "node_modules"),
    join(root, "node_modules"),
  ]) {
    const binDir = join(nodeModules, ".bin");
    // The root package's local and hoisted paths are the same directory.
    if (seen.has(binDir)) continue;
    seen.add(binDir);
    for (const entry of binPackages(binDir, cache).get(packageName) ?? []) {
      if (!output.includes(entry)) output.push(entry);
    }
  }
  cache.bins.set(key, output);
  return output;
}

function isDeclared(name: string, declarations: Map<string, DependencyKind[]>): boolean {
  return declarations.has(name);
}

const REQUIREMENT_KINDS = ["dependencies", "peerDependencies", "optionalDependencies"] as const;

function pnpmIndex(nodeModules: string, cache: ScanCache): Map<string, string[]> {
  const cached = cache.pnpmIndexes.get(nodeModules);
  if (cached) return cached;
  const index = new Map<string, string[]>();
  try {
    for (const entry of readdirSync(join(nodeModules, ".pnpm"))) {
      const separator = entry.indexOf("@", 1);
      if (separator <= 0) continue;
      const pkgKey = entry.slice(0, separator);
      const list = index.get(pkgKey);
      if (list) list.push(entry);
      else index.set(pkgKey, [entry]);
    }
  } catch {
    // No pnpm store.
  }
  cache.pnpmIndexes.set(nodeModules, index);
  return index;
}

function pnpmManifest(nodeModules: string, name: string, cache: ScanCache): PackageJson | null {
  const entries = pnpmIndex(nodeModules, cache).get(name.replaceAll("/", "+"));
  if (!entries) return null;
  for (const entry of entries) {
    const path = join(nodeModules, ".pnpm", entry, "node_modules", name, "package.json");
    const parsed = readPackageJsonFile(path, cache);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Directory names directly linked in one `node_modules` root.
 *
 * Dependency analysis asks for every declared name in every workspace
 * context. Probing `<root>/<name>/package.json` with `existsSync` for names
 * that are not installed is the dominant cost on a monorepo. One `readdir`
 * per root turns those probes into in-memory lookups; scoped packages are
 * expanded once when their scope directory is first seen.
 */
function nodeModuleIndex(nodeModules: string, cache: ScanCache): Set<string> {
  const cached = cache.nodeModuleIndexes.get(nodeModules);
  if (cached) return cached;
  const names = new Set<string>();
  try {
    for (const entry of readdirSync(nodeModules)) {
      if (entry.startsWith(".")) continue;
      if (entry.startsWith("@")) {
        try {
          for (const child of readdirSync(join(nodeModules, entry))) names.add(`${entry}/${child}`);
        } catch {
          // An unreadable scope has no linked packages.
        }
      } else {
        names.add(entry);
      }
    }
  } catch {
    // A missing node_modules directory has no linked packages.
  }
  cache.nodeModuleIndexes.set(nodeModules, names);
  return names;
}

/**
 * Read an installed package manifest, preferring the package-local tree and
 * falling back to the hoisted root tree used by npm/pnpm workspaces, then to
 * the pnpm content-addressed store when the package is not linked.
 */
function installedPackageJson(
  root: string,
  directory: string,
  name: string,
  cache: ScanCache,
): PackageJson | null {
  const key = `${directory}\0${name}`;
  const cached = cache.manifests.get(key);
  if (cached !== undefined) return cached;
  const localModules = join(root, directory, "node_modules");
  const rootModules = join(root, "node_modules");
  let result: PackageJson | null = null;
  for (const modules of [localModules, rootModules]) {
    if (!nodeModuleIndex(modules, cache).has(name)) continue;
    result = readPackageJsonFile(join(modules, name, "package.json"), cache);
    if (result) break;
  }
  result ??= pnpmManifest(localModules, name, cache) ?? pnpmManifest(rootModules, name, cache);
  cache.manifests.set(key, result);
  return result;
}

const boundaryPatternCache = new Map<string, RegExp>();

function boundaryPatternFor(name: string): RegExp {
  const cached = boundaryPatternCache.get(name);
  if (cached) {
    cached.lastIndex = 0;
    return cached;
  }
  const pattern = new RegExp(
    `(^|[^A-Za-z0-9_-])${escapeRegExp(name)}($|[^A-Za-z0-9_-])`,
    "g",
  );
  boundaryPatternCache.set(name, pattern);
  return pattern;
}

function relevantConfigFiles(
  root: string,
  context: PackageContext,
  directories: string[],
  cache: ScanCache,
): string[] {
  const files = new Set<string>(context.configFiles);
  const scope = context.directory === "" ? directories : [context.directory];
  for (const directory of scope) {
    for (const entry of readdirCached(root, directory, cache)) {
      if (!entry.isFile()) continue;
      const relative = directory === "" ? entry.name : `${directory}/${entry.name}`;
      if (isConfigFile(relative)) files.add(relative);
    }
  }
  return [...files].sort();
}

// Names that are also common source/config file extensions. A config glob
// (`*.test.tsx`, `*.{js,ts,tsx}`) is not evidence that a package with that
// name is used.
const FILE_EXTENSION_NAMES = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts",
  "json", "jsonc", "css", "scss", "sass", "less", "styl",
  "vue", "svelte", "astro", "mdx", "md", "html", "yaml", "yml",
]);

function configMentions(
  root: string,
  file: string,
  name: string,
  cache: ScanCache,
): boolean {
  const text = readTextCached(root, file, cache);
  if (text === null) return false;
  // Most dependencies never appear in a given config. The literal check is
  // much cheaper than running the boundary regex below.
  if (!text.includes(name)) return false;
  // `/` is a boundary: a scoped package is often referenced inside a path
  // (`node_modules/@biomejs/biome/schema.json`).
  const pattern = boundaryPatternFor(name);
  for (const match of text.matchAll(pattern)) {
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    const before = text[start - 1] ?? "";
    const after = text[start + name.length] ?? "";
    if (FILE_EXTENSION_NAMES.has(name)) {
      // `*.test.tsx`, `**/*.tsx`, `\\.tsx?$`
      if (before === "." || before === "*" || after === "?") continue;
      // `*.{js,ts,tsx}`
      if ((before === "," || before === "{") && (after === "}" || after === ",")) continue;
    }
    return true;
  }
  return false;
}

/** Names a config file may use for a dependency (`eslint-config-next` -> `next`). */
function dependencyAliases(name: string): string[] {
  const aliases = new Set([name]);
  for (const prefix of [
    "eslint-config-",
    "eslint-plugin-",
    "eslint-import-resolver-",
    "prettier-plugin-",
  ]) {
    if (name.startsWith(prefix)) aliases.add(name.slice(prefix.length));
  }
  return [...aliases];
}

// Ambient type packages whose globals are visible without an explicit
// `types` entry. These are never reported unused.
const GLOBAL_TYPE_PACKAGES = new Set([
  "@types/node",
  "@types/react",
  "@types/react-dom",
  "@types/jest",
  "@types/mocha",
  "@types/chai",
  "@types/jasmine",
  "@types/qunit",
  "@types/webpack-env",
]);

/** `@types/babel__core` -> `@babel/core`; `@types/foo` -> `foo`. */
function typesTarget(name: string): string | null {
  if (!name.startsWith("@types/")) return null;
  const rest = name.slice("@types/".length);
  if (rest.includes("__")) return `@${rest.replace("__", "/")}`;
  return rest;
}

/** Package names listed in `compilerOptions.types` across tsconfig files. */
function compilerTypeNames(
  root: string,
  files: string[],
  cache: ScanCache,
): Set<string> {
  const names = new Set<string>();
  for (const file of files) {
    if (!/(^|\/)tsconfig(?:\.[^/]*)?\.json$/.test(file)) continue;
    const text = readTextCached(root, file, cache);
    if (text === null) continue;
    const match = /"types"\s*:\s*\[([^\]]*)\]/.exec(text);
    if (!match) continue;
    const list = match[1];
    if (!list) continue;
    for (const item of list.matchAll(/"([^"]+)"/g)) {
      const name = item[1];
      if (name) names.add(name);
    }
  }
  return names;
}

function mentionsAny(
  root: string,
  file: string,
  aliases: string[],
  cache: ScanCache,
): boolean {
  return aliases.some((alias) => configMentions(root, file, alias, cache));
}

/**
 * Next.js loads `babel-plugin-react-compiler` when `reactCompiler` is enabled,
 * but the package name never appears in the config. Next.js 16 uses the
 * top-level option; Next.js 15 used `experimental.reactCompiler`. A truthy
 * boolean or an options object counts; `false`, dynamic values, and comments
 * that do not match the option shape do not.
 */
function nextReactCompilerEnabled(
  root: string,
  files: string[],
  cache: ScanCache,
): boolean {
  for (const file of files) {
    if (!/(^|\/)next\.config\.[cm]?[jt]s$/.test(file)) continue;
    const text = readTextCached(root, file, cache);
    if (text !== null && /\breactCompiler\s*:\s*(?:true|\{)/.test(text)) return true;
  }
  return false;
}

function fileNameMentions(file: string, aliases: string[]): boolean {
  const base = file.split("/").pop()?.toLowerCase() ?? "";
  return aliases.some((alias) => {
    const name = alias.toLowerCase();
    if (!base.includes(name)) return false;
    // A config file's extension is not evidence that an extension-named
    // package is used (`tsconfig.json` does not use the `json` package).
    if (FILE_EXTENSION_NAMES.has(name) && base.endsWith(`.${name}`)) return false;
    return true;
  });
}

interface WalkOptions {
  extensions: RegExp;
  maxDepth?: number;
  includeHidden?: boolean;
}

const SHELL_EXTENSION = /\.(?:sh|bash|zsh)$/i;
const CSS_EXTENSION = /\.(?:css|scss|sass|less|styl|pcss)$/i;
const MARKUP_EXTENSION = /\.(?:vue|svelte|astro)$/i;
const EXTRA_TOOL_EXTENSION = /\.(?:[cm]?[jt]sx?|json)$/i;

/** Walk `directory` once for all surface classes (`shell`, `css`, `configs`, `markup`). */
function collectPackageSurfaces(
  root: string,
  directory: string,
  cache: ScanCache,
): PackageSurfaces {
  const cached = cache.surfaces.get(directory);
  if (cached) return cached;
  const surfaces: PackageSurfaces = { shell: [], css: [], configs: [], markup: [] };
  const walk = (relative: string, depth: number): void => {
    for (const entry of readdirCached(root, relative, cache)) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (isIgnoredDirectory(root, path, entry.name) || entry.name.startsWith(".")) continue;
        if (depth < 5) walk(path, depth + 1);
      } else if (entry.isFile()) {
        if (depth <= 4) {
          if (SHELL_EXTENSION.test(entry.name)) surfaces.shell.push(path);
          if (isConfigName(entry.name)) surfaces.configs.push(path);
        }
        if (CSS_EXTENSION.test(entry.name)) surfaces.css.push(path);
        if (MARKUP_EXTENSION.test(entry.name)) surfaces.markup.push(path);
      }
    }
  };
  walk(directory, 0);
  surfaces.shell.sort();
  surfaces.css.sort();
  surfaces.configs.sort();
  surfaces.markup.sort();
  cache.surfaces.set(directory, surfaces);
  return surfaces;
}

const IGNORED_TOOL_CACHE_DIRS = new Set([...IGNORED_DIRECTORIES, "cache", ".cache"]);

/** Bounded walk including hidden dirs (for `jest/`, `.storybook/`, and `.vitepress/` helpers). */
function walkHiddenToolDir(root: string, start: string, cache: ScanCache): string[] {
  const cached = cache.extraToolFiles.get(start);
  if (cached) return cached;
  const output: string[] = [];
  if (directoryExists(root, start, cache)) {
    const walk = (relative: string, depth: number): void => {
      if (depth > 4) return;
      for (const entry of readdirCached(root, relative, cache)) {
        const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
        if (entry.isDirectory()) {
          if (IGNORED_TOOL_CACHE_DIRS.has(entry.name)) continue;
          walk(path, depth + 1);
        } else if (entry.isFile() && EXTRA_TOOL_EXTENSION.test(entry.name)) {
          output.push(path);
        }
      }
    };
    walk(start, 0);
    output.sort();
  }
  cache.extraToolFiles.set(start, output);
  return output;
}

/**
 * Shared test and tool infrastructure: Jest helpers, Storybook/VitePress
 * configuration, and config files in subdirectories. These files execute tools
 * but are not part of a package's module graph, so they are scanned by content
 * instead.
 */
function toolConfigFiles(
  root: string,
  directory: string,
  surfaces: PackageSurfaces,
  cache: ScanCache,
): string[] {
  const prefix = directory === "" ? "" : `${directory}/`;
  const starts = new Set<string>();
  for (const name of ["jest", ".storybook", ".vitepress"]) {
    starts.add(`${prefix}${name}`);
    // Shared root tooling applies to every workspace package.
    if (directory !== "" && name !== ".vitepress") starts.add(name);
  }
  const files = new Set<string>(surfaces.configs);
  for (const start of starts) {
    for (const file of walkHiddenToolDir(root, start, cache)) files.add(file);
  }
  return [...files].sort();
}

/** Files executed by git hooks or shell tooling, not by the module graph. */
function shellFiles(
  root: string,
  directory: string,
  surfaces: PackageSurfaces,
  cache: ScanCache,
): string[] {
  const files = new Set<string>(surfaces.shell);
  const hooks = `${directory === "" ? "" : `${directory}/`}.husky`;
  // Most packages have no hooks directory. A failed recursive read throws on
  // every package context; one stat avoids the exceptions.
  if (directoryExists(root, hooks, cache)) {
    const walkHooks = (relative: string): void => {
      for (const entry of readdirCached(root, relative, cache)) {
        if (entry.isDirectory()) {
          if (entry.name === "_") continue;
          walkHooks(`${relative}/${entry.name}`);
        } else if (entry.isFile()) {
          files.add(`${relative}/${entry.name}`);
        }
      }
    };
    walkHooks(hooks);
  }
  return [...files].sort();
}

/** Package scripts across the package scope (workspace children for a root). */
function scriptTokensFor(
  context: PackageContext,
  directories: string[],
  scriptTokensByDir: Map<string, Set<string>>,
): Set<string> {
  const tokens = new Set<string>();
  if (context.directory === "") {
    for (const directory of directories) {
      for (const token of scriptTokensByDir.get(directory) ?? []) tokens.add(token);
    }
    return tokens;
  }
  const prefix = `${context.directory}/`;
  for (const directory of directories) {
    if (directory === context.directory || directory.startsWith(prefix)) {
      for (const token of scriptTokensByDir.get(directory) ?? []) tokens.add(token);
    }
  }
  return tokens;
}

/** Collect every matching package directory (including root `""`) along `path`'s prefixes. */
function visitMatchingPackageDirs(
  path: string,
  dirSet: Set<string>,
  hasRoot: boolean,
  visit: (directory: string) => void,
): string | null {
  let longest: string | null = null;
  if (hasRoot) {
    visit("");
    longest = "";
  }
  let slash = path.indexOf("/");
  while (slash > 0) {
    const candidate = path.slice(0, slash);
    if (dirSet.has(candidate)) {
      visit(candidate);
      longest = candidate;
    }
    slash = path.indexOf("/", slash + 1);
  }
  return longest;
}

/**
 * Analyze unused and unlisted dependencies for every discovered package.
 *
 * `ignore` is a repository-wide allowlist of dependency names (for example a
 * runtime tool that is intentionally invoked outside the repository).
 */
export function analyzeDependencies(
  root: string,
  snapshot: SnapshotLike,
  ignore: string[] = [],
  manifests?: readonly PackageManifest[],
  cache: ScanCache = newScanCache(),
): DependencyReport {
  const ignored = new Set(ignore);
  const discovered: PackageManifest[] = manifests
    ? [...manifests]
    : discoverPackageDirectories(root, cache).flatMap((directory) => {
        const json = readPackageJson(join(root, directory));
        return json ? [{ directory, json }] : [];
      });
  discovered.sort((left, right) =>
    left.directory.length - right.directory.length || compareText(left.directory, right.directory));
  const validDiscovered = discovered.filter(
    ({ json }) => Boolean(json && typeof json === "object"),
  );
  const directories = validDiscovered.map((entry) => entry.directory);
  const dirSet = new Set(directories);
  const hasRoot = dirSet.has("");
  // Files, modules, unknowns, and entries name the same paths repeatedly.
  // Resolve each directory's package owners once instead of walking its
  // prefixes again for every file in it.
  const ownersByDir = new Map<string, string[]>();
  const ownersOf = (path: string): string[] => {
    const slash = path.lastIndexOf("/");
    const directory = slash < 0 ? "" : path.slice(0, slash);
    const cached = ownersByDir.get(directory);
    if (cached !== undefined) return cached;
    const owners: string[] = [];
    visitMatchingPackageDirs(directory, dirSet, hasRoot, (owner) => {
      owners.push(owner);
    });
    ownersByDir.set(directory, owners);
    return owners;
  };
  const scriptTokensByDir = new Map<string, Set<string>>();
  const buckets = new Map<string, {
    configFiles: string[];
    modules: SnapshotModule[];
    directModules: Set<string>;
    frameworks: Set<string>;
    hasUnknown: boolean;
  }>();
  for (const { directory, json } of validDiscovered) {
    const tokens = new Set<string>();
    for (const script of Object.values(json.scripts ?? {})) {
      for (const token of shellTokens(script)) tokens.add(token);
    }
    scriptTokensByDir.set(directory, tokens);
    buckets.set(directory, {
      configFiles: [],
      modules: [],
      directModules: new Set(),
      frameworks: new Set(),
      hasUnknown: false,
    });
  }

  const modules = snapshot.modules ?? [];
  const files = snapshot.files ?? [];
  const generatedFiles = new Set<string>(snapshot.generatedFiles ?? []);
  const unparsedFiles = new Set<string>(snapshot.unparsedFiles ?? []);
  const snapshotPaths = new Set<string>();
  for (const file of files) {
    const path = typeof file === "string" ? file : file.path;
    snapshotPaths.add(path);
    if (snapshot.generatedFiles === undefined && typeof file !== "string" && file.generated === true) {
      generatedFiles.add(path);
    }
    if (snapshot.unparsedFiles === undefined && typeof file !== "string" && file.parseStatus === "error") {
      unparsedFiles.add(path);
    }
  }
  // Config files are the only per-file fact the package buckets need. When
  // the evidence walk already classified every file, filter that set instead
  // of rechecking every snapshot file against the config pattern.
  if (cache.primed !== null) {
    const { configs, known } = cache.primed;
    for (const path of configs) {
      if (!snapshotPaths.has(path)) continue;
      for (const directory of ownersOf(path)) buckets.get(directory)?.configFiles.push(path);
    }
    for (const path of snapshotPaths) {
      if (known.has(path) || !isConfigFile(path)) continue;
      for (const directory of ownersOf(path)) buckets.get(directory)?.configFiles.push(path);
    }
  } else {
    for (const path of snapshotPaths) {
      if (!isConfigFile(path)) continue;
      for (const directory of ownersOf(path)) buckets.get(directory)?.configFiles.push(path);
    }
  }

  const unknowns = snapshot.unknowns ?? [];
  const unknownPackages = new Set<string>();
  for (const unknown of unknowns) {
    if (unknown.package) unknownPackages.add(unknown.package);
    if (unknown.file !== undefined) {
      for (const directory of ownersOf(unknown.file)) {
        const bucket = buckets.get(directory);
        if (bucket) bucket.hasUnknown = true;
      }
    }
  }

  for (const module of modules) {
    const owners = ownersOf(module.path);
    for (const directory of owners) buckets.get(directory)?.modules.push(module);
    if (owners.length > 0 && owners[owners.length - 1] === "") {
      buckets.get("")?.directModules.add(module.path);
    }
  }

  for (const entry of snapshot.entries ?? []) {
    const file = entry.symbol.split("#")[0] ?? entry.symbol;
    for (const directory of ownersOf(file)) {
      buckets.get(directory)?.frameworks.add(entry.framework);
    }
  }

  // A module is live when its `__module__` symbol is reachable. Without
  // liveness data, or when the module symbol is missing (a parse failure), the
  // module stays live: dependency findings must fail closed.
  const liveSymbols = snapshot.live ? new Set(snapshot.live) : null;
  // Precompute the dead module paths once. The inner loop asks about every
  // module, so rebuilding `path#__module__` there costs a string per file.
  let deadModules: Set<string> | null = null;
  if (liveSymbols) {
    deadModules = new Set<string>();
    if (snapshot.moduleKeys) {
      for (const key of snapshot.moduleKeys) {
        if (key.endsWith("#__module__") && !liveSymbols.has(key)) {
          deadModules.add(key.slice(0, -"#__module__".length));
        }
      }
    } else {
      for (const symbol of snapshot.symbols ?? []) {
        if (
          symbol.kind === "module"
          && symbol.key.endsWith("#__module__")
          && !liveSymbols.has(symbol.key)
        ) {
          deadModules.add(symbol.key.slice(0, -"#__module__".length));
        }
      }
    }
  }
  const allNames = new Set<string>();
  const contexts: PackageContext[] = [];
  const contextByDir = new Map<string, PackageContext>();
  for (const { directory, json } of validDiscovered) {
    const name = json.name ?? (directory === "" ? "root" : directory);
    allNames.add(name);
    const bucket = buckets.get(directory)!;
    const context: PackageContext = {
      name,
      directory,
      json,
      configFiles: bucket.configFiles,
      modules: bucket.modules,
      directModules: bucket.directModules,
      frameworks: bucket.frameworks,
      hasUnknown: bucket.hasUnknown || unknownPackages.has(name),
    };
    contexts.push(context);
    contextByDir.set(directory, context);
  }

  const reports: PackageDependencyReport[] = [];
  for (const context of contexts) {
    const declarations = new Map<string, DependencyKind[]>();
    for (const kind of DEPENDENCY_KINDS) {
      for (const name of Object.keys(context.json[kind] ?? {})) {
        const list = declarations.get(name) ?? [];
        list.push(kind);
        declarations.set(name, list);
      }
    }
    // Alias sets are consulted for every config/CSS/shell file. Derive them
    // once per package instead of rebuilding them inside the file loops.
    const aliasesByName = new Map<string, string[]>();
    for (const name of declarations.keys()) {
      aliasesByName.set(name, dependencyAliases(name));
    }
    const aliasesOf = (name: string): string[] => aliasesByName.get(name) ?? [name];
    const used = new Set<string>();
    const productionUsed = new Set<string>();
    // A direct production import, as opposed to a framework entry, a build
    // helper, or a transitive runtime requirement. Promotion of a dev
    // dependency needs direct import evidence; the weaker signals keep a
    // runtime dependency from being demoted but are not enough to promote.
    const directProduction = new Set<string>();
    const developmentUsed = new Set<string>();
    const productionEvidence = new Map<string, string[]>();
    const usedBy: Record<string, string[]> = {};
    const mark = (name: string, evidence: string, usage: "prod" | "dev" = "dev"): void => {
      if (!declarations.has(name)) return;
      used.add(name);
      if (usage === "prod") {
        productionUsed.add(name);
        const evidenceList = productionEvidence.get(name) ?? [];
        if (!evidenceList.includes(evidence)) evidenceList.push(evidence);
        productionEvidence.set(name, evidenceList);
      } else {
        developmentUsed.add(name);
      }
      const list = usedBy[name] ?? [];
      list.push(evidence);
      usedBy[name] = list;
    };

    // npm publishes bundled dependencies inside the package tarball. The name
    // is a distribution contract, not an import, so a bundled package is never
    // a removal or move candidate. `true` bundles every runtime dependency.
    const bundled = new Set<string>();
    for (const field of ["bundleDependencies", "bundledDependencies"] as const) {
      const value = context.json[field];
      if (value === true) {
        for (const name of Object.keys(context.json.dependencies ?? {})) bundled.add(name);
      } else if (Array.isArray(value)) {
        for (const name of value) bundled.add(name);
      }
    }
    for (const name of bundled) mark(name, "package.json bundled dependency");

    // A dynamic access, generated file, or parse failure in the package scope
    // can hide a production import. Misplacement is opt-in evidence, so any
    // such gap keeps the whole package's declarations where they are.
    const placementUnsafe = context.hasUnknown
      || context.modules.some((module) =>
        generatedFiles.has(module.path) || unparsedFiles.has(module.path));

    const deadImporters = new Map<string, string[]>();
    const noteDeadImport = (name: string, path: string): void => {
      const list = deadImporters.get(name) ?? [];
      if (!list.includes(path)) list.push(path);
      deadImporters.set(name, list);
    };
    for (const module of context.modules) {
      const live = deadModules === null || !deadModules.has(module.path);
      const development = cache.primed !== null && cache.primed.known.has(module.path)
        ? cache.primed.development.has(module.path)
        : isDevelopmentModule(module.path);
      // Mark declared dependencies from every specifier, including workspace
      // siblings that resolve to source instead of being external packages.
      for (const specifier of module.specifiers) {
        const name = packageNameOf(specifier, declarations);
        if (!name) continue;
        if (live) {
          mark(name, module.path, development ? "dev" : "prod");
          if (!development) directProduction.add(name);
        } else {
          noteDeadImport(name, module.path);
        }
      }
      // Type-only references (`import("pkg").Config`, JSDoc `@type`) are
      // dependency evidence even when no runtime module imports the package.
      // They never make a package a production runtime dependency.
      for (const specifier of module.typeRefs ?? []) {
        const name = packageNameOf(specifier, declarations);
        if (!name) continue;
        if (live) mark(name, module.path, "dev");
        else noteDeadImport(name, module.path);
      }
    }

    // Framework entries imply their runtime packages even when the package is
    // reached through conventions or a JSX transform instead of an import.
    for (const framework of context.frameworks) {
      for (const name of FRAMEWORK_PACKAGES[framework] ?? []) {
        mark(name, `${framework} entry`, "prod");
      }
    }

    const surfaces = collectPackageSurfaces(root, context.directory, cache);
    const scriptTokens = scriptTokensFor(context, directories, scriptTokensByDir);
    for (const name of declarations.keys()) {
      const aliases = aliasesOf(name);
      if (aliases.some((alias) => scriptTokens.has(alias))) {
        mark(name, "package.json script");
        continue;
      }
      if (binNames(root, context.directory, name, cache).some((bin) => scriptTokens.has(bin))) {
        mark(name, "package.json script (bin)");
      }
    }

    // Shell scripts and git hooks execute tools outside the module graph.
    const hookTokens = new Set<string>();
    for (const file of shellFiles(root, context.directory, surfaces, cache)) {
      try {
        for (const token of shellTokens(readFileSync(join(root, file), "utf8"))) {
          hookTokens.add(token);
        }
      } catch {
        // An unreadable hook cannot prove usage.
      }
    }
    for (const name of declarations.keys()) {
      if (used.has(name)) continue;
      const aliases = aliasesOf(name);
      if (aliases.some((alias) => hookTokens.has(alias))) mark(name, "shell script");
      else if (binNames(root, context.directory, name, cache).some((bin) => hookTokens.has(bin))) {
        mark(name, "shell script (bin)");
      }
    }
    if (declarations.has("husky") && existsSync(join(root, context.directory, ".husky"))) {
      mark("husky", ".husky hooks");
    }

    // CSS tool directives (`@plugin`, `@import`, `@apply`) are tool config.
    for (const file of surfaces.css) {
      for (const name of declarations.keys()) {
        if (used.has(name)) continue;
        if (mentionsAny(root, file, aliasesOf(name), cache)) mark(name, file);
      }
    }

    // Config files: content, filename, and package.json tool fields. Shared
    // Jest/Storybook helpers and nested config files execute tools too.
    const relevantConfigs = relevantConfigFiles(root, context, directories, cache);
    const configFiles = new Set([
      ...relevantConfigs,
      ...toolConfigFiles(root, context.directory, surfaces, cache),
    ]);
    for (const file of [...configFiles].sort()) {
      for (const name of declarations.keys()) {
        if (used.has(name)) continue;
        const aliases = aliasesOf(name);
        if (mentionsAny(root, file, aliases, cache) || fileNameMentions(file, aliases)) {
          mark(name, file);
        }
      }
    }
    // Next.js names the React Compiler package by convention, not by string:
    // `reactCompiler: true` (16) or `experimental.reactCompiler` (15) loads
    // `babel-plugin-react-compiler`.
    if (
      declarations.has("babel-plugin-react-compiler") &&
      nextReactCompilerEnabled(root, [...configFiles], cache)
    ) {
      mark("babel-plugin-react-compiler", "next.config reactCompiler");
    }
    for (const key of Object.keys(context.json)) {
      if (declarations.has(key)) mark(key, `package.json ${key}`);
    }

    // Surfaces the parser does not read (Vue, Svelte, Astro) can still import
    // packages; a mention is enough to avoid a false finding. MDX is parsed
    // for its ESM boundary, so prose is not dependency evidence.
    for (const file of surfaces.markup) {
      for (const name of declarations.keys()) {
        if (used.has(name)) continue;
        if (mentionsAny(root, file, aliasesOf(name), cache)) mark(name, file);
      }
    }

    // The compiler itself is infrastructure: a project that typechecks needs it.
    if (declarations.has("typescript")) mark("typescript", "TypeScript compiler");

    // `importHelpers` emits imports of tslib from the compiler.
    if (declarations.has("tslib")) {
      for (const file of relevantConfigs) {
        if (!/tsconfig/.test(file)) continue;
        const text = readTextCached(root, file, cache);
        if (text !== null && /"importHelpers"\s*:\s*true/.test(text)) {
          mark("tslib", `${file} importHelpers`, "prod");
          break;
        }
      }
    }

    // Framework-provided runtime dependencies that are not in the manifest's
    // dependency lists but are required when the framework is used.
    if (used.has("next") && declarations.has("sharp")) {
      mark("sharp", "required by next", "prod");
    }
    if (
      used.has("karma") &&
      [...configFiles].some((file) => /(?:^|\/)karma\.conf\./.test(file))
    ) {
      for (const name of declarations.keys()) {
        if (name.startsWith("karma-")) mark(name, "karma plugin");
      }
    }

    // Requirements can be read from installed manifests or, when the
    // repository is not installed, from a small conservative map of ecosystem
    // peers. A used dependency can require another declared dependency: a
    // framework peer (`react-dom` for `next`), a test-runner peer (`vite` for
    // `vitest`), or a tool runtime (`tailwindcss` for
    // `@tailwindcss/postcss`). Removing the required package would be
    // redundant, not provably dead, so usage propagates to a fixpoint.
    const requirementCache = new Map<string, string[]>();
    const requirementsOf = (name: string): string[] => {
      const cached = requirementCache.get(name);
      if (cached) return cached;
      const output = new Set<string>(KNOWN_REQUIREMENTS[name] ?? []);
      const manifest = installedPackageJson(root, context.directory, name, cache);
      if (manifest) {
        for (const kind of REQUIREMENT_KINDS) {
          for (const dependency of Object.keys(manifest[kind] ?? {})) output.add(dependency);
        }
      }
      const requirements = [...output];
      requirementCache.set(name, requirements);
      return requirements;
    };

    let changed = true;
    while (changed) {
      changed = false;
      for (const requirer of [...used].sort()) {
        if (!declarations.has(requirer)) continue;
        for (const dependency of requirementsOf(requirer)) {
          if (!declarations.has(dependency) || used.has(dependency) || ignored.has(dependency)) {
            continue;
          }
          mark(
            dependency,
            `required by ${requirer}`,
            productionUsed.has(requirer) ? "prod" : "dev",
          );
          changed = true;
        }
      }
    }

    // Type packages are paired with their runtime package. A type package is
    // kept when its target is used, when it provides ambient globals, or when
    // tsconfig lists it explicitly. When the target is declared but unused,
    // both declarations are stale and both are reported.
    const compilerTypes = compilerTypeNames(root, [...configFiles], cache);
    for (const name of declarations.keys()) {
      if (!name.startsWith("@types/")) continue;
      if (GLOBAL_TYPE_PACKAGES.has(name)) {
        mark(name, "TypeScript types");
        continue;
      }
      const short = name.slice("@types/".length);
      if (compilerTypes.has(short) || compilerTypes.has(name)) {
        mark(name, "tsconfig types");
        continue;
      }
      const target = typesTarget(name);
      if (target && declarations.has(target)) {
        if (used.has(target)) mark(name, `types for ${target}`);
        // An unused runtime package makes its type package stale too.
        continue;
      }
      // An orphan type package may provide globals; without a typecheck it is
      // not safe to call it dead.
      mark(name, "TypeScript types");
    }

    // A peer or optional package provided by a declared dependency is not an
    // unlisted dependency: it is expected to come with the dependency. Regular
    // transitive dependencies are not suppressed: importing one directly is a
    // real missing declaration.
    const declaredRequirements = new Set<string>();
    for (const name of declarations.keys()) {
      for (const dependency of KNOWN_REQUIREMENTS[name] ?? []) declaredRequirements.add(dependency);
      const manifest = installedPackageJson(root, context.directory, name, cache);
      if (!manifest) continue;
      for (const kind of ["peerDependencies", "optionalDependencies"] as const) {
        for (const dependency of Object.keys(manifest[kind] ?? {})) {
          declaredRequirements.add(dependency);
        }
      }
    }

    const unused: UnusedDependency[] = [];
    for (const [name, kinds] of [...declarations].sort(([a], [b]) => compareText(a, b))) {
      if (ignored.has(name) || used.has(name)) continue;
      const kind = kinds[0] ?? "dependencies";
      if (kind === "peerDependencies" || kind === "optionalDependencies") continue;
      if (kinds.includes("peerDependencies") || kinds.includes("optionalDependencies")) continue;
      const declaration = context.json[kind]?.[name] ?? "";
      if (declaration.startsWith("workspace:") || declaration.startsWith("file:")) continue;
      const dead = [...(deadImporters.get(name) ?? [])].sort();
      const reason =
        dead.length > 0
          ? `only imported by modules with no live symbols: ${dead.slice(0, 3).join(", ")}${
              dead.length > 3 ? `, +${dead.length - 3} more` : ""
            }`
          : "no import, script, bin, or tool-config reference";
      unused.push({ name, kind, version: declaration, reason });
    }

    // Misplaced dependencies are a separate action from removal. The evidence
    // must be one-sided: a production import keeps a package in
    // `dependencies`; development-only imports, scripts, and tool configs keep
    // it in `devDependencies`. Any dynamic access or generated/parsed file in
    // the package scope keeps every declaration where it is.
    const misplaced: MisplacedDependency[] = [];
    if (!placementUnsafe) {
      for (const [name, kinds] of [...declarations].sort(([a], [b]) => compareText(a, b))) {
        if (ignored.has(name) || bundled.has(name) || allNames.has(name)) continue;
        if (!used.has(name)) continue;
        if (kinds.includes("peerDependencies") || kinds.includes("optionalDependencies")) continue;
        if (kinds.length !== 1) continue;
        const kind = kinds[0];
        if (kind !== "dependencies" && kind !== "devDependencies") continue;
        const declaration = context.json[kind]?.[name] ?? "";
        if (declaration.startsWith("workspace:") || declaration.startsWith("file:")) continue;
        const production = productionUsed.has(name);
        const development = developmentUsed.has(name);
        if (kind === "dependencies" && !production && development) {
          const evidence = [...(usedBy[name] ?? [])].sort();
          const detail = evidence.slice(0, 3).join(", ");
          misplaced.push({
            name,
            kind,
            targetKind: "devDependencies",
            version: declaration,
            reason: `only development evidence references it${
              detail.length > 0 ? `: ${detail}${evidence.length > 3 ? `, +${evidence.length - 3} more` : ""}` : ""
            }`,
          });
        } else if (kind === "devDependencies" && directProduction.has(name)) {
          const evidence = [...(productionEvidence.get(name) ?? [])].sort();
          const detail = evidence.slice(0, 3).join(", ");
          misplaced.push({
            name,
            kind,
            targetKind: "dependencies",
            version: declaration,
            reason: `production code imports it${
              detail.length > 0 ? `: ${detail}${evidence.length > 3 ? `, +${evidence.length - 3} more` : ""}` : ""
            }`,
          });
        }
      }
    }

    // A nested package's module list already contains exactly its own
    // subtree. Only the root list also carries workspace children, which are
    // analyzed under their own packages instead.
    const moduleFiles = context.directory === "" ? context.directModules : null;
    // A nested workspace package can import a dependency hoisted to an
    // ancestor package. That is not an unlisted dependency.
    const ancestorDeclarations = new Set<string>();
    if (context.directory !== "") {
      visitMatchingPackageDirs(context.directory, dirSet, hasRoot, (ancestorDir) => {
        const other = contextByDir.get(ancestorDir);
        if (!other) return;
        for (const kind of DEPENDENCY_KINDS) {
          for (const name of Object.keys(other.json[kind] ?? {})) ancestorDeclarations.add(name);
        }
      });
    }
    const byName = new Map<string, { importedBy: string[]; specifiers: string[] }>();
    const transitiveByName = new Map<string, { importedBy: string[]; specifiers: string[] }>();
    for (const module of context.modules) {
      if (moduleFiles !== null && !moduleFiles.has(module.path)) continue;
      if (
        context.directory === "" &&
        STANDALONE_PREFIXES.some((prefix) => module.path.startsWith(prefix))
      ) {
        continue;
      }
      const specifiers = new Set(module.external ?? module.specifiers);
      // Type-only references are usage evidence above, but they are not
      // unlisted evidence: a JSDoc `import("pkg")` in a tool config is often
      // satisfied by the tool's own transitive types, and a genuinely missing
      // type package is caught by the typecheck.
      for (const specifier of specifiers) {
        const name = packageNameOf(specifier);
        if (!name || isBuiltin(name) || ignored.has(name)) continue;
        if (name === context.name || TOOL_PACKAGES.has(name)) continue;
        if (isDeclared(name, declarations) || ancestorDeclarations.has(name)) {
          continue;
        }
        // A workspace sibling is declared in at least one package; it is not an
        // unlisted external dependency.
        if (allNames.has(name)) continue;
        // A package provided by a declared dependency (peer, optional, or a
        // known runtime requirement) is informational. Removing it would be
        // redundant, not a missing declaration.
        const target = declaredRequirements.has(name) ? transitiveByName : byName;
        const entry = target.get(name) ?? { importedBy: [], specifiers: [] };
        if (!entry.importedBy.includes(module.path)) entry.importedBy.push(module.path);
        if (!entry.specifiers.includes(specifier)) entry.specifiers.push(specifier);
        target.set(name, entry);
      }
    }
    const unlisted: UnlistedDependency[] = [];
    for (const [name, entry] of [...byName].sort(([a], [b]) => compareText(a, b))) {
      unlisted.push({
        name,
        importedBy: entry.importedBy.sort(),
        specifiers: entry.specifiers.sort(),
      });
    }
    const transitive: UnlistedDependency[] = [];
    for (const [name, entry] of [...transitiveByName].sort(([a], [b]) => compareText(a, b))) {
      transitive.push({
        name,
        importedBy: entry.importedBy.sort(),
        specifiers: entry.specifiers.sort(),
      });
    }

    if (
      unused.length === 0 &&
      misplaced.length === 0 &&
      unlisted.length === 0 &&
      transitive.length === 0
    ) {
      continue;
    }
    reports.push({
      name: context.name,
      directory: context.directory,
      unused,
      misplaced,
      unlisted,
      transitive,
      counts: {
        dependencies: Object.keys(context.json.dependencies ?? {}).length,
        devDependencies: Object.keys(context.json.devDependencies ?? {}).length,
        used: used.size,
      },
    });
  }

  const unusedByKind: Record<DependencyKind, number> = {
    dependencies: 0,
    devDependencies: 0,
    optionalDependencies: 0,
    peerDependencies: 0,
  };
  for (const report of reports) {
    for (const item of report.unused) unusedByKind[item.kind] += 1;
  }
  return {
    packages: reports,
    summary: {
      packages: reports.length,
      unused: reports.reduce((total, report) => total + report.unused.length, 0),
      misplaced: reports.reduce((total, report) => total + report.misplaced.length, 0),
      unlisted: reports.reduce((total, report) => total + report.unlisted.length, 0),
      transitive: reports.reduce((total, report) => total + report.transitive.length, 0),
      unusedByKind,
    },
  };
}
