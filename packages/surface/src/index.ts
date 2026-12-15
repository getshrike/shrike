import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";

import { lazyTypeScript } from "@shrike/ts-runtime";
import type * as TypeScript from "typescript";

import { scriptText } from "./script.ts";

let analysisRoot = process.cwd();
const ts = lazyTypeScript(() => analysisRoot);

/**
 * Static reference search for string-surface keys.
 *
 * The search is deliberately one-sided: a key is reported only when every
 * access it can see is static. One dynamic access (`process.env` passed as an
 * object, `t(variable)`, `config[key]`) removes the whole family for that file
 * or config and emits a blocker. A false negative is acceptable; a false
 * positive is not.
 *
 * The analysis output stays report-only. The explicit `clean --with` path is
 * the policy decision: it requires a whole-line, whole-member, or whole-file
 * transform, runs the configured checks, and records a receipt.
 */

export type SurfaceKind =
  | "unused-env-var"
  | "unused-i18n-key"
  | "unused-config-key"
  | "unused-asset";

export interface SurfaceCandidate {
  kind: SurfaceKind;
  file: string;
  key: string;
  line: number;
  lines: number;
  detail: string;
  /**
   * Files in the analyzed graph that reference this asset but are dead. A
   * dead-only reference is reported but stays advisory for cleanup: removing
   * the asset while its referrer can still load would change runtime behavior.
   */
  deadReferrers?: string[];
}

export interface SurfaceBlocker {
  kind: string;
  file: string;
  reason: string;
}

export interface SurfaceReport {
  candidates: SurfaceCandidate[];
  blockers: SurfaceBlocker[];
  summary: {
    env: number;
    i18n: number;
    config: number;
    assets: number;
    blockers: number;
  };
}

export interface SurfaceSnapshot {
  files: readonly { path: string }[];
  graphHash?: string;
  /** Graph liveness facts used to attribute references to live or dead code. */
  live?: readonly string[];
  candidates?: readonly string[];
  unusedFiles?: readonly string[];
  symbols?: readonly {
    key: string;
    file: string;
    span?: { start?: number; end?: number };
  }[];
  modules?: readonly {
    file: string;
    specifiers?: readonly string[];
  }[];
}

export interface SurfaceOptions {
  env?: boolean;
  i18n?: boolean;
  config?: boolean;
  assets?: boolean;
  /** Cache root; the analysis is skipped when the key is already present. */
  cacheDir?: string;
}

/** Bump when the search changes so old cache entries cannot be reused. */
const SURFACE_CACHE_VERSION = "3";
const SURFACE_CACHE_SCHEMA = "1.0";

const SKIP_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  ".shrike",
  "dist",
  "build",
  ".next",
  "coverage",
  "vendor",
]);

const MAX_DEPTH = 5;

function walk(
  root: string,
  relative: string,
  depth: number,
  accept: (path: string) => boolean,
  out: string[],
): void {
  if (depth < 0) return;
  let entries;
  try {
    entries = readdirSync(join(root, relative), { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((left, right) => compareText(left.name, right.name));
  for (const entry of entries) {
    if (SKIP_DIRECTORIES.has(entry.name)) continue;
    const path = relative.length === 0 ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      walk(root, path, depth - 1, accept, out);
    } else if (entry.isFile() && accept(path)) {
      out.push(path);
    }
  }
}

function read(root: string, path: string): string {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return "";
  }
}

function lineCount(text: string): number {
  return text.length === 0 ? 0 : text.split("\n").length;
}

interface SourceUnit {
  path: string;
  text: string;
  sourceFile: TypeScript.SourceFile;
  /**
   * Raw text for formats whose executable expressions are not fully captured
   * by the parsed script (component templates, MDX, HTML). Those formats keep
   * the conservative raw scan so a missed template read cannot become a
   * deletion candidate.
   */
  fallback: string | null;
}

const RAW_FALLBACK_EXTENSIONS = [".vue", ".svelte", ".astro", ".mdx", ".md", ".html"];

function needsRawFallback(path: string): boolean {
  const lower = path.toLowerCase();
  return RAW_FALLBACK_EXTENSIONS.some((suffix) => lower.endsWith(suffix));
}

function scriptKind(path: string): TypeScript.ScriptKind {
  const lower = path.toLowerCase();
  if (lower.endsWith(".tsx") || lower.endsWith(".jsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".vue") || lower.endsWith(".svelte") || lower.endsWith(".astro")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return ts.ScriptKind.JS;
  if (lower.endsWith(".json")) return ts.ScriptKind.JSON;
  return ts.ScriptKind.TS;
}

function sourceTexts(
  root: string,
  snapshot: SurfaceSnapshot,
): SourceUnit[] {
  return snapshot.files
    .map((file) => ({ path: file.path, text: read(root, file.path) }))
    .filter((file) => file.text.length > 0)
    .map((file) => ({
      ...file,
      fallback: needsRawFallback(file.path) ? file.text : null,
      sourceFile: ts.createSourceFile(
        file.path,
        scriptText(file.path, file.text),
        ts.ScriptTarget.Latest,
        true,
        scriptKind(file.path),
      ),
    }));
}

/** Code-point comparison. Never use locale collation in analysis output. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isStringValue(
  node: TypeScript.Node | undefined,
): node is TypeScript.StringLiteral | TypeScript.NoSubstitutionTemplateLiteral {
  return node !== undefined
    && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
}

function isProcessEnvRoot(node: TypeScript.Expression): boolean {
  if (!ts.isPropertyAccessExpression(node)) return false;
  if (!ts.isIdentifier(node.name) || node.name.text !== "env") return false;
  const base = node.expression;
  if (ts.isIdentifier(base)) return base.text === "process" || base.text === "Bun";
  return ts.isMetaProperty(base)
    && base.keywordToken === ts.SyntaxKind.ImportKeyword
    && ts.isIdentifier(base.name)
    && base.name.text === "meta";
}

function isDenoEnvRoot(node: TypeScript.Expression): boolean {
  return ts.isPropertyAccessExpression(node)
    && ts.isIdentifier(node.name)
    && node.name.text === "env"
    && ts.isIdentifier(node.expression)
    && node.expression.text === "Deno";
}

function isDenoEnvGet(node: TypeScript.Expression): boolean {
  return ts.isPropertyAccessExpression(node)
    && ts.isIdentifier(node.name)
    && node.name.text === "get"
    && isDenoEnvRoot(node.expression);
}

function calleeName(node: TypeScript.Expression): string | null {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) return node.name.text;
  return null;
}

function isReferenceIdentifier(node: TypeScript.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isMethodDeclaration(parent) && parent.name === node) return false;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return false;
  if (ts.isGetAccessorDeclaration(parent) && parent.name === node) return false;
  if (ts.isSetAccessorDeclaration(parent) && parent.name === node) return false;
  if (ts.isPropertySignature(parent) && parent.name === node) return false;
  if (ts.isMethodSignature(parent) && parent.name === node) return false;
  return true;
}

/** The 1-based line of a JSON key's first occurrence, or 1. */
function jsonKeyLine(text: string, key: string): number {
  const leaf = key.slice(key.lastIndexOf(".") + 1);
  const needle = JSON.stringify(leaf);
  const index = text.indexOf(needle);
  return index < 0 ? 1 : text.slice(0, index).split("\n").length;
}

function envFiles(root: string): string[] {
  const files: string[] = [];
  walk(root, "", 2, (path) => {
    const name = posix.basename(path);
    return name === ".env" || name.startsWith(".env.");
  }, files);
  return files.sort();
}

/** Conservative raw fallback for templates and documents the TS parser cannot read. */
function rawEnvReads(text: string, used: Set<string>): boolean {
  let staticReads = 0;
  for (const match of text.matchAll(
    /(?:process|Bun)\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*["']([^"']+)["']\s*\])/g,
  )) {
    staticReads += 1;
    const name = match[1] ?? match[2];
    if (name) used.add(name);
  }
  for (const match of text.matchAll(
    /import\.meta\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*["']([^"']+)["']\s*\])/g,
  )) {
    staticReads += 1;
    const name = match[1] ?? match[2];
    if (name) used.add(name);
  }
  for (const match of text.matchAll(
    /Deno\.env\.get\(\s*["']([^"']+)["']\s*\)/g,
  )) {
    staticReads += 1;
    if (match[1]) used.add(match[1]);
  }
  const total = [
    ...text.matchAll(/(?:process|Bun|Deno)\.env\b|import\.meta\.env\b/g),
  ].length;
  return total > staticReads;
}

function envAnalysis(
  root: string,
  sources: readonly SourceUnit[],
): { candidates: SurfaceCandidate[]; blockers: SurfaceBlocker[] } {
  const files = envFiles(root);
  if (files.length === 0) return { candidates: [], blockers: [] };

  const declarations: { file: string; key: string; line: number }[] = [];
  for (const file of files) {
    const text = read(root, file);
    text.split("\n").forEach((line, index) => {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (match?.[1]) declarations.push({ file, key: match[1], line: index + 1 });
    });
  }
  if (declarations.length === 0) return { candidates: [], blockers: [] };

  const used = new Set<string>();
  const blockers: SurfaceBlocker[] = [];
  for (const source of sources) {
    let dynamic = false;
    const visit = (node: TypeScript.Node): void => {
      if (isProcessEnvRoot(node as TypeScript.Expression) || isDenoEnvRoot(node as TypeScript.Expression)) {
        dynamic = true;
        return;
      }
      if (
        ts.isPropertyAccessExpression(node)
        && isProcessEnvRoot(node.expression)
      ) {
        if (ts.isIdentifier(node.name)) used.add(node.name.text);
        else dynamic = true;
        return;
      }
      if (
        ts.isElementAccessExpression(node)
        && isProcessEnvRoot(node.expression)
      ) {
        const argument = node.argumentExpression;
        if (isStringValue(argument)) used.add(argument.text);
        else dynamic = true;
        return;
      }
      if (ts.isCallExpression(node) && isDenoEnvGet(node.expression)) {
        const argument = node.arguments[0];
        if (isStringValue(argument)) used.add(argument.text);
        else dynamic = true;
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(source.sourceFile);
    if (source.fallback !== null && rawEnvReads(source.fallback, used)) dynamic = true;
    if (dynamic) {
      blockers.push({
        kind: "env-dynamic-access",
        file: source.path,
        reason: "env is read dynamically; static reference search cannot decide the declared names",
      });
    }
  }
  if (blockers.length > 0) return { candidates: [], blockers };

  const candidates = declarations
    .filter((declaration) => !used.has(declaration.key))
    .map((declaration) => ({
      kind: "unused-env-var" as const,
      file: declaration.file,
      key: declaration.key,
      line: declaration.line,
      lines: 1,
      detail: `no analyzed file reads ${declaration.key} through a static process.env, import.meta.env, Bun.env, or Deno.env access`,
    }));
  return { candidates, blockers };
}

interface JsonLeaf {
  key: string;
  line: number;
}

function flattenJson(value: unknown, prefix: string, out: string[]): void {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      flattenJson(child, prefix.length === 0 ? key : `${prefix}.${key}`, out);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      flattenJson(child, prefix.length === 0 ? String(index) : `${prefix}.${index}`, out);
    });
    return;
  }
  if (prefix.length > 0) out.push(prefix);
}

function jsonLeaves(text: string): JsonLeaf[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const keys: string[] = [];
  flattenJson(parsed, "", keys);
  const leaves: JsonLeaf[] = [];
  let cursor = 0;
  for (const key of keys) {
    const leaf = key.slice(key.lastIndexOf(".") + 1);
    const needle = JSON.stringify(leaf);
    const found = text.indexOf(needle, cursor);
    const line = found < 0 ? 1 : text.slice(0, found).split("\n").length;
    if (found >= 0) cursor = found + needle.length;
    leaves.push({ key, line });
  }
  return leaves;
}

function translationFiles(root: string): string[] {
  const files: string[] = [];
  walk(root, "", MAX_DEPTH, (path) => {
    if (!path.toLowerCase().endsWith(".json")) return false;
    return /(^|\/)(locales|i18n|messages|translations|lang)\//i.test(path);
  }, files);
  return files.sort();
}

function staticFormatMessageId(node: TypeScript.Expression | undefined): string | null {
  if (node === undefined || !ts.isObjectLiteralExpression(node)) return null;
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    if (!ts.isIdentifier(property.name) || property.name.text !== "id") continue;
    return isStringValue(property.initializer) ? property.initializer.text : null;
  }
  return null;
}

/** Conservative raw fallback for templates and documents the TS parser cannot read. */
function rawI18nReads(text: string, used: Set<string>): boolean {
  const masked = text.replace(
    /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g,
    "function $1/*decl*/(",
  );
  let staticReads = 0;
  for (const match of masked.matchAll(
    /(?<![A-Za-z0-9_$])(?:\$t|t|translate)\s*\(\s*(["'])([^"']+)\1/g,
  )) {
    staticReads += 1;
    if (match[2]) used.add(match[2]);
  }
  for (const match of masked.matchAll(
    /formatMessage\s*\(\s*\{\s*id\s*:\s*(["'])([^"']+)\1/g,
  )) {
    staticReads += 1;
    if (match[2]) used.add(match[2]);
  }
  const total = [
    ...masked.matchAll(
      /(?<![A-Za-z0-9_$])(?:\$t|t|translate|formatMessage)\s*\(/g,
    ),
  ].length;
  return total > staticReads;
}

function i18nAnalysis(
  root: string,
  sources: readonly SourceUnit[],
): { candidates: SurfaceCandidate[]; blockers: SurfaceBlocker[] } {
  const files = translationFiles(root);
  if (files.length === 0) return { candidates: [], blockers: [] };

  const used = new Set<string>();
  const blockers: SurfaceBlocker[] = [];
  for (const source of sources) {
    let dynamic = false;
    const visit = (node: TypeScript.Node): void => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node.expression);
        if (name === "t" || name === "$t" || name === "translate") {
          const argument = node.arguments[0];
          if (isStringValue(argument)) used.add(argument.text);
          else dynamic = true;
        } else if (name === "formatMessage") {
          const id = staticFormatMessageId(node.arguments[0]);
          if (id !== null) used.add(id);
          else dynamic = true;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source.sourceFile);
    if (source.fallback !== null && rawI18nReads(source.fallback, used)) dynamic = true;
    if (dynamic) {
      blockers.push({
        kind: "i18n-dynamic-key",
        file: source.path,
        reason: "a translation call uses a dynamic key; static reference search cannot decide the key",
      });
    }
  }
  if (blockers.length > 0) return { candidates: [], blockers };

  const candidates: SurfaceCandidate[] = [];
  for (const file of files) {
    const text = read(root, file);
    for (const leaf of jsonLeaves(text)) {
      const covered = [...used].some(
        (key) => leaf.key === key || leaf.key.startsWith(`${key}.`),
      );
      if (covered) continue;
      candidates.push({
        kind: "unused-i18n-key",
        file,
        key: leaf.key,
        line: leaf.line,
        lines: 1,
        detail: `no analyzed file passes ${leaf.key} to a static translation call`,
      });
    }
  }
  return { candidates, blockers };
}

const TOOL_CONFIGS = new Set([
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "shrike.config.json",
]);

function configFiles(root: string): string[] {
  const files: string[] = [];
  walk(root, "", 4, (path) => {
    if (!path.toLowerCase().endsWith(".json")) return false;
    if (path.endsWith(".schema.json")) return false;
    const base = posix.basename(path);
    if (TOOL_CONFIGS.has(base) || base.startsWith("tsconfig.")) return false;
    return path.startsWith("config/") || base === "config.json" || base.endsWith(".config.json");
  }, files);
  return files.sort();
}

function configSchemaPath(file: string): string {
  return file.endsWith(".json")
    ? `${file.slice(0, -".json".length)}.schema.json`
    : `${file}.schema.json`;
}

/** A non-literal `import()` or `require()` can load a config without a static reader. */
function hasDynamicModuleLoad(source: SourceUnit): boolean {
  let dynamic = false;
  const visit = (node: TypeScript.Node): void => {
    if (ts.isCallExpression(node)) {
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isImport || isRequire) && !isStringValue(node.arguments[0])) dynamic = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source.sourceFile);
  if (dynamic || source.fallback === null) return dynamic;
  return /(?<![A-Za-z0-9_$])import\s*\(\s*(?!["'])/.test(source.fallback)
    || /(?<![A-Za-z0-9_$])require\s*\(\s*(?!["'])/.test(source.fallback);
}

interface ConfigReader {
  source: SourceUnit;
  binding: string;
  /** Start of the AST binding identifier; -1 for a raw fallback reader. */
  declarationStart: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripRawReaderDeclaration(text: string, binding: string): string {
  const escaped = escapeRegExp(binding);
  return text
    .replace(
      new RegExp(
        `^\\s*import\\s+${escaped}\\s+from\\s+["'][^"']+["']\\s*;?\\s*$`,
        "gm",
      ),
      "",
    )
    .replace(
      new RegExp(
        `^\\s*(?:const|let|var)\\s+${escaped}\\s*=\\s*require\\(\\s*["'][^"']+["']\\s*\\)\\s*;?\\s*$`,
        "gm",
      ),
      "",
    );
}

function rawConfigReaders(source: SourceUnit, target: string): ConfigReader[] {
  const text = source.fallback ?? "";
  const readers: ConfigReader[] = [];
  for (const match of text.matchAll(
    /import\s+([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["']/g,
  )) {
    if (match[1] && resolveRelative(source.path, match[2] ?? "") === target) {
      readers.push({ source, binding: match[1], declarationStart: -1 });
    }
  }
  for (const match of text.matchAll(
    /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*["']([^"']+)["']\s*\)/g,
  )) {
    if (match[1] && resolveRelative(source.path, match[2] ?? "") === target) {
      readers.push({ source, binding: match[1], declarationStart: -1 });
    }
  }
  return readers;
}

function configReaders(source: SourceUnit, target: string): ConfigReader[] {
  if (source.fallback !== null) return rawConfigReaders(source, target);
  const readers: ConfigReader[] = [];
  const visit = (node: TypeScript.Node): void => {
    if (ts.isImportDeclaration(node) && isStringValue(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (
        clause !== undefined
        && !clause.isTypeOnly
        && clause.name !== undefined
        && resolveRelative(source.path, node.moduleSpecifier.text) === target
      ) {
        readers.push({
          source,
          binding: clause.name.text,
          declarationStart: clause.name.getStart(source.sourceFile),
        });
      }
    }
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "require"
      && isStringValue(node.arguments[0])
      && resolveRelative(source.path, node.arguments[0].text) === target
      && ts.isVariableDeclaration(node.parent)
      && ts.isIdentifier(node.parent.name)
    ) {
      readers.push({
        source,
        binding: node.parent.name.text,
        declarationStart: node.parent.name.getStart(source.sourceFile),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source.sourceFile);
  return readers;
}

/** Return true when the binding is used as a whole or through a computed key. */
function configReaderDynamic(reader: ConfigReader, used: Set<string>): boolean {
  if (reader.declarationStart < 0) {
    const text = stripRawReaderDeclaration(reader.source.fallback ?? "", reader.binding);
    const escaped = escapeRegExp(reader.binding);
    let staticReads = 0;
    for (const match of text.matchAll(new RegExp(
      `\\b${escaped}\\s*\\.\\s*([A-Za-z_$][\\w$]*)|\\b${escaped}\\s*\\[\\s*["']([^"']+)["']\\s*\\]`,
      "g",
    ))) {
      staticReads += 1;
      const key = match[1] ?? match[2];
      if (key) used.add(key);
    }
    const total = [...text.matchAll(new RegExp(`\\b${escaped}\\b`, "g"))].length;
    return total > staticReads;
  }
  let dynamic = false;
  const visit = (node: TypeScript.Node): void => {
    if (
      ts.isIdentifier(node)
      && node.text === reader.binding
      && node.getStart(reader.source.sourceFile) !== reader.declarationStart
      && isReferenceIdentifier(node)
    ) {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        if (ts.isIdentifier(parent.name)) used.add(parent.name.text);
        else dynamic = true;
        return;
      }
      if (ts.isElementAccessExpression(parent) && parent.expression === node) {
        if (isStringValue(parent.argumentExpression)) used.add(parent.argumentExpression.text);
        else dynamic = true;
        return;
      }
      dynamic = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(reader.source.sourceFile);
  return dynamic;
}

function resolveRelative(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const joined = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
  return joined.endsWith(".json") ? joined : `${joined}.json`;
}

function configAnalysis(
  root: string,
  sources: readonly SourceUnit[],
): { candidates: SurfaceCandidate[]; blockers: SurfaceBlocker[] } {
  const candidates: SurfaceCandidate[] = [];
  const blockers: SurfaceBlocker[] = [];
  for (const source of sources) {
    if (hasDynamicModuleLoad(source)) {
      blockers.push({
        kind: "config-reader-dynamic",
        file: source.path,
        reason: "a dynamic import or require can load a config file outside the static reader set",
      });
    }
  }
  if (blockers.length > 0) return { candidates: [], blockers };
  for (const file of configFiles(root)) {
    const schemaPath = configSchemaPath(file);
    const schemaText = read(root, schemaPath);
    let properties: string[] = [];
    if (schemaText.length > 0) {
      try {
        const schema = JSON.parse(schemaText) as { properties?: Record<string, unknown> };
        properties = Object.keys(schema.properties ?? {}).sort();
      } catch {
        properties = [];
      }
    }
    if (properties.length === 0) {
      blockers.push({
        kind: "config-schema-unknown",
        file,
        reason: "no sibling schema with top-level properties; config keys cannot be enumerated",
      });
      continue;
    }

    const readers = sources.flatMap((source) => configReaders(source, file));
    if (readers.length === 0) {
      blockers.push({
        kind: "config-reader-unknown",
        file,
        reason: "no analyzed file imports this config; readers may live outside the source graph",
      });
      continue;
    }

    const used = new Set<string>();
    const dynamic = readers.some((reader) => configReaderDynamic(reader, used));
    if (dynamic) {
      blockers.push({
        kind: "config-dynamic-access",
        file,
        reason: "a config binding is used as a whole or through computed access",
      });
      continue;
    }
    const configText = read(root, file);
    for (const key of properties) {
      if (used.has(key)) continue;
      candidates.push({
        kind: "unused-config-key",
        file,
        key,
        line: jsonKeyLine(configText, key),
        lines: 1,
        detail: `no analyzed reader reads ${key} from ${file}`,
      });
    }
  }
  return { candidates, blockers };
}

function assetFiles(root: string): string[] {
  const files: string[] = [];
  walk(root, "public", MAX_DEPTH, () => true, files);
  return files.sort();
}

interface AssetLiveness {
  provided: boolean;
  live: Set<string>;
  candidates: Set<string>;
  unusedFiles: Set<string>;
  symbolsByFile: Map<string, { key: string; start: number; end: number }[]>;
}

function assetLiveness(snapshot: SurfaceSnapshot): AssetLiveness {
  const provided = snapshot.live !== undefined
    || snapshot.candidates !== undefined
    || snapshot.unusedFiles !== undefined;
  const symbolsByFile = new Map<string, { key: string; start: number; end: number }[]>();
  for (const symbol of snapshot.symbols ?? []) {
    if (!symbol.span || typeof symbol.span.start !== "number" || typeof symbol.span.end !== "number") continue;
    if (symbol.key.endsWith("#__module__")) continue;
    const list = symbolsByFile.get(symbol.file) ?? [];
    list.push({ key: symbol.key, start: symbol.span.start, end: symbol.span.end });
    symbolsByFile.set(symbol.file, list);
  }
  for (const list of symbolsByFile.values()) {
    list.sort((left, right) => left.start - right.start || left.end - right.end || compareText(left.key, right.key));
  }
  return {
    provided,
    live: new Set(snapshot.live ?? []),
    candidates: new Set(snapshot.candidates ?? []),
    unusedFiles: new Set(snapshot.unusedFiles ?? []),
    symbolsByFile,
  };
}

function enclosingAssetSymbol(
  liveness: AssetLiveness,
  file: string,
  byteOffset: number,
): string | undefined {
  let matched: { key: string; start: number; end: number } | undefined;
  for (const symbol of liveness.symbolsByFile.get(file) ?? []) {
    if (byteOffset < symbol.start || byteOffset > symbol.end) continue;
    if (matched === undefined || symbol.end - symbol.start <= matched.end - matched.start) {
      matched = symbol;
    }
  }
  return matched?.key;
}

type ReferenceStatus = "live" | "dead";

function livenessOfReference(
  liveness: AssetLiveness,
  file: string,
  symbol: string | undefined,
): ReferenceStatus {
  if (!liveness.provided) return "live";
  if (symbol !== undefined) {
    if (liveness.live.has(symbol)) return "live";
    if (liveness.candidates.has(symbol)) return "dead";
  }
  if (file === "") return "live";
  return livenessOfFile(liveness, file);
}

function livenessOfFile(liveness: AssetLiveness, file: string): ReferenceStatus {
  if (!liveness.provided) return "live";
  if (liveness.unusedFiles.has(file)) return "dead";
  const moduleKey = `${file}#__module__`;
  if (liveness.candidates.has(moduleKey) && !liveness.live.has(moduleKey)) return "dead";
  const symbols = liveness.symbolsByFile.get(file) ?? [];
  if (symbols.length > 0) {
    const anyLive = symbols.some((symbol) => liveness.live.has(symbol.key));
    const allCandidates = symbols.every((symbol) => liveness.candidates.has(symbol.key));
    if (!anyLive && allCandidates) return "dead";
  }
  // Symbols that are neither candidates nor explicitly dead remain
  // protected: failing closed keeps an asset when liveness is uncertain.
  return "live";
}

function utf16ToByteOffset(text: string, position: number): number {
  return Buffer.byteLength(text.slice(0, Math.max(0, position)), "utf8");
}

function publicUrlPrefixes(root: string): string[] {
  const prefixes = new Set<string>();
  for (const name of ["next.config.ts", "next.config.js", "next.config.mjs", "next.config.cjs"]) {
    const text = read(root, name);
    if (text.length === 0) continue;
    for (const match of text.matchAll(/\b(?:basePath|assetPrefix)\s*:\s*["']([^"']+)["']/g)) {
      const value = match[1] ?? "";
      if (value.startsWith("/") && !value.startsWith("//")) {
        const normalized = posix.normalize(value).replace(/\/+$/, "");
        if (normalized.length > 1) prefixes.add(normalized);
      }
    }
  }
  return [...prefixes].sort(compareText);
}

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** Normalize one static URL/path into public-relative candidates. */
function publicPathCandidates(value: string, prefixes: readonly string[]): string[] {
  const trimmed = value.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) return [];
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("//")
    || lower.startsWith("data:") || lower.startsWith("blob:") || lower.startsWith("javascript:")
    || lower.startsWith("mailto:") || lower.startsWith("#")
  ) {
    return [];
  }
  const withoutSuffix = trimmed.split(/[?#]/, 1)[0] ?? "";
  const decoded = safeDecode(withoutSuffix);
  if (decoded === null || decoded.length === 0) return [];
  let path = decoded.replace(/\\/g, "/");
  const direct: string[] = [];
  if (path.startsWith("/")) {
    path = path.replace(/^\/+/, "");
  } else if (path.startsWith("./")) {
    path = path.slice(2);
  }
  if (path.startsWith("..")) return [];
  const normalized = posix.normalize(path);
  if (normalized === "." || normalized.startsWith("../") || normalized === "..") return [];
  const clean = normalized.replace(/^\/+/, "");
  if (clean.length === 0) return [];
  direct.push(clean);
  for (const prefix of prefixes) {
    const bare = prefix.replace(/^\/+/, "");
    if (clean === bare) continue;
    if (clean.startsWith(`${bare}/`)) {
      const stripped = clean.slice(bare.length + 1);
      if (stripped.length > 0 && !direct.includes(stripped)) direct.push(stripped);
    }
  }
  return direct;
}

function publicPathPrefix(value: string, prefixes: readonly string[]): string | null {
  const decoded = safeDecode(value);
  if (decoded === null) return null;
  let path = decoded.replace(/\\/g, "/");
  if (path.startsWith("/")) path = path.replace(/^\/+/, "");
  else if (path.startsWith("./")) path = path.slice(2);
  if (path.startsWith("..")) return null;
  path = path.split(/[?#]/, 1)[0] ?? "";
  const normalized = posix.normalize(path);
  if (normalized === ".") return "";
  let clean = normalized.replace(/^\/+/, "");
  for (const prefix of prefixes) {
    const bare = prefix.replace(/^\/+/, "");
    if (clean.startsWith(bare) && (clean === bare || clean.startsWith(`${bare}/`))) {
      clean = clean.slice(bare.length).replace(/^\/+/, "");
      break;
    }
  }
  if (clean.length === 0) return "";
  if (clean.endsWith("/")) return clean;
  return clean;
}

function referenceMatchesPublicFile(value: string, relative: string, prefixes: readonly string[]): boolean {
  return publicPathCandidates(value, prefixes).includes(relative);
}

function resolvePublicPathFromFile(
  fromFile: string,
  specifier: string,
  prefixes: readonly string[],
): string[] {
  const direct = publicPathCandidates(specifier, prefixes);
  if (direct.length > 0) return direct;
  if (!specifier.startsWith(".")) return [];
  const withoutSuffix = specifier.split(/[?#]/, 1)[0] ?? "";
  const resolved = posix.normalize(posix.join(posix.dirname(fromFile), withoutSuffix));
  if (!resolved.startsWith("public/")) return [];
  return [resolved.slice("public/".length)];
}

function splitSrcSet(value: string): string[] {
  const out: string[] = [];
  for (const part of value.split(",")) {
    const token = part.trim().split(/\s+/)[0];
    if (token) out.push(token);
  }
  return out;
}

const SRC_SET_ATTRIBUTES = new Set(["srcset", "imagesrcset"]);
const ASSET_JSX_ATTRIBUTES = new Set([
  "src", "srcdoc", "poster", "content", "data", "imagesrcset",
]);

function jsxAttributeName(node: TypeScript.JsxAttribute): string {
  const name = node.name;
  if (ts.isIdentifier(name)) return name.text;
  return name.getText();
}

function isAssetLoadingCallee(node: TypeScript.Expression, method: string): boolean {
  if (ts.isIdentifier(node)) return node.text === method;
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
    return node.name.text === method;
  }
  return false;
}

function isMetaGlobCallee(node: TypeScript.Expression): boolean {
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
    if (node.name.text === "glob" && ts.isMetaProperty(node.expression)) {
      return node.expression.keywordToken === ts.SyntaxKind.ImportKeyword;
    }
    if (node.name.text === "context" && ts.isIdentifier(node.expression)) {
      return node.expression.text === "require";
    }
  }
  return false;
}

function staticExpressionText(node: TypeScript.Expression): string | null {
  if (isStringValue(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return staticExpressionText(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticExpressionText(node.left);
    const right = staticExpressionText(node.right);
    return left !== null && right !== null ? left + right : null;
  }
  return null;
}

function dynamicExpressionPrefix(node: TypeScript.Expression, depth = 0): string | null {
  if (depth > 20) return null;
  if (ts.isParenthesizedExpression(node)) return dynamicExpressionPrefix(node.expression, depth + 1);
  if (ts.isTemplateExpression(node)) return node.head.text;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticExpressionText(node.left);
    if (left !== null) return left;
    return dynamicExpressionPrefix(node.left, depth + 1);
  }
  if (ts.isConditionalExpression(node)) {
    return dynamicExpressionPrefix(node.whenTrue, depth + 1)
      ?? dynamicExpressionPrefix(node.whenFalse, depth + 1);
  }
  return null;
}

interface AssetReference {
  file: string;
  status: ReferenceStatus;
  path: string;
}

interface AssetDynamicAccess {
  file: string;
  status: ReferenceStatus;
  /** Public-relative path prefix. An empty string means every public asset. */
  scope: string | null;
}

interface AssetExtraction {
  references: AssetReference[];
  dynamic: AssetDynamicAccess[];
  cssImporters: Map<string, { file: string; status: ReferenceStatus }[]>;
}

function resolveImportedStylesheet(root: string, fromFile: string, specifier: string): string | null {
  const clean = specifier.split(/[?#]/, 1)[0] ?? "";
  if (!/\.(?:css|scss|sass|less|styl)$/i.test(clean)) return null;
  let resolved: string;
  if (clean.startsWith("/")) {
    resolved = posix.normalize(clean.replace(/^\/+/, ""));
  } else if (clean.startsWith(".")) {
    resolved = posix.normalize(posix.join(posix.dirname(fromFile), clean));
  } else {
    return null;
  }
  if (resolved.startsWith("..") || resolved.length === 0) return null;
  return existsSync(join(root, resolved)) ? resolved : null;
}

function collectAssetSources(
  root: string,
  snapshot: SurfaceSnapshot,
  sources: readonly SourceUnit[],
  publicFiles: readonly string[],
  liveness: AssetLiveness,
): AssetExtraction {
  const references: AssetReference[] = [];
  const dynamic: AssetDynamicAccess[] = [];
  const cssImporters = new Map<string, { file: string; status: ReferenceStatus }[]>();
  const publicSet = new Set(publicFiles);
  const prefixes = publicUrlPrefixes(root);
  const cssDiscovered = new Set<string>();

  const cssStatus = new Map<string, ReferenceStatus>();
  const recordCssImporter = (
    stylesheet: string,
    importer: string,
    status: ReferenceStatus,
  ): void => {
    cssDiscovered.add(stylesheet);
    const list = cssImporters.get(stylesheet) ?? [];
    list.push({ file: importer, status });
    cssImporters.set(stylesheet, list);
    const previous = cssStatus.get(stylesheet);
    if (previous !== "live" && (status === "live" || previous === undefined)) {
      cssStatus.set(stylesheet, status);
    }
  };

  const addReference = (
    file: string,
    status: ReferenceStatus,
    value: string,
  ): void => {
    for (const candidate of publicPathCandidates(value, prefixes)) {
      if (publicSet.has(candidate)) references.push({ file, status, path: candidate });
    }
  };

  const addResolvedReference = (
    file: string,
    fromFile: string,
    status: ReferenceStatus,
    value: string,
  ): void => {
    const candidates = resolvePublicPathFromFile(fromFile, value, prefixes);
    for (const candidate of candidates) {
      if (publicSet.has(candidate)) references.push({ file, status, path: candidate });
    }
  };

  const addDynamic = (
    file: string,
    status: ReferenceStatus,
    rawPrefix: string | null,
    forceGlobal = false,
  ): void => {
    if (status === "dead") return;
    if (forceGlobal || rawPrefix === null) {
      dynamic.push({ file, status, scope: null });
      return;
    }
    const prefix = publicPathPrefix(rawPrefix, prefixes);
    if (prefix === null) return;
    const matches = prefix.length === 0
      ? publicFiles.length > 0
      : publicFiles.some((path) => path.startsWith(prefix));
    if (!matches) return;
    dynamic.push({ file, status, scope: prefix });
  };

  for (const source of sources) {
    const statusFor = (node: TypeScript.Node): ReferenceStatus => {
      const start = utf16ToByteOffset(source.text, node.getStart(source.sourceFile));
      let parent: TypeScript.Node | undefined = node;
      while (parent && (ts.isExpression(parent) || ts.isStatement(parent))) {
        // The enclosing symbol is found by offset; expression parenthesization
        // does not change it.
        break;
      }
      const symbol = enclosingAssetSymbol(liveness, source.path, start);
      return livenessOfReference(liveness, source.path, symbol);
    };

    const visit = (node: TypeScript.Node): void => {
      const status = statusFor(node);

      if (ts.isImportDeclaration(node) && isStringValue(node.moduleSpecifier)) {
        const specifier = node.moduleSpecifier.text;
        const stylesheet = resolveImportedStylesheet(root, source.path, specifier);
        if (stylesheet !== null) {
          recordCssImporter(stylesheet, source.path, livenessOfFile(liveness, source.path));
        } else {
          addResolvedReference(source.path, source.path, livenessOfFile(liveness, source.path), specifier);
        }
        return;
      }
      if (ts.isExportDeclaration(node) && node.moduleSpecifier && isStringValue(node.moduleSpecifier)) {
        addResolvedReference(source.path, source.path, livenessOfFile(liveness, source.path), node.moduleSpecifier.text);
        return;
      }

      if (ts.isJsxAttribute(node)) {
        const name = jsxAttributeName(node).toLowerCase();
        if (node.initializer) {
          const values: string[] = [];
          if (ts.isStringLiteral(node.initializer)) values.push(node.initializer.text);
          if (SRC_SET_ATTRIBUTES.has(name) && ts.isStringLiteral(node.initializer)) {
            for (const token of splitSrcSet(node.initializer.text)) addReference(source.path, status, token);
            return;
          }
          if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
            const expression = node.initializer.expression;
            const staticText = staticExpressionText(expression);
            if (staticText !== null) {
              if (SRC_SET_ATTRIBUTES.has(name)) {
                for (const token of splitSrcSet(staticText)) addReference(source.path, status, token);
              } else {
                addReference(source.path, status, staticText);
              }
              return;
            }
            const pathContext = ASSET_JSX_ATTRIBUTES.has(name)
              || (name === "href" && dynamicExpressionPrefix(expression)?.trim().startsWith("/") === true);
            if (pathContext) {
              const prefix = dynamicExpressionPrefix(expression);
              addDynamic(source.path, status, prefix, prefix === null && ASSET_JSX_ATTRIBUTES.has(name));
              return;
            }
          }
        }
      }

      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL") {
        const first = node.arguments?.[0];
        if (first === undefined) {
          ts.forEachChild(node, visit);
          return;
        }
        const staticText = staticExpressionText(first);
        if (staticText !== null) {
          addReference(source.path, status, staticText);
          return;
        }
        const prefix = dynamicExpressionPrefix(first);
        addDynamic(source.path, status, prefix, prefix === null);
        return;
      }

      if (ts.isCallExpression(node) && isMetaGlobCallee(node.expression)) {
        const argument = node.arguments[0];
        const value = argument ? staticExpressionText(argument) : null;
        if (value === null) {
          addDynamic(source.path, status, null, true);
        } else {
          const clean = value.split(/[?#]/, 1)[0] ?? value;
          const wildcard = clean.search(/[*?[\]{}]/);
          const staticPart = wildcard === -1 ? clean : clean.slice(0, wildcard);
          const base = staticPart.endsWith("/") ? staticPart : posix.dirname(staticPart);
          let resolved: string;
          if (clean.startsWith("/")) {
            resolved = posix.normalize(clean.replace(/^\/+/, ""));
          } else {
            resolved = posix.normalize(posix.join(posix.dirname(source.path), clean));
          }
          const baseResolved = clean.startsWith("/")
            ? posix.normalize(base.replace(/^\/+/, ""))
            : posix.normalize(posix.join(posix.dirname(source.path), base));
          if (resolved === "public" || resolved.startsWith("public/") || baseResolved === "public" || baseResolved.startsWith("public/")) {
            let scope = baseResolved === "public" ? "" : baseResolved.replace(/^public\/?/, "");
            if (!scope.endsWith("/") && scope.length > 0) scope = `${scope}/`;
            const matches = scope.length === 0
              ? publicFiles.length > 0
              : publicFiles.some((path) => path.startsWith(scope));
            if (matches) dynamic.push({ file: source.path, status, scope });
          } else if (!clean.startsWith("/") && !clean.startsWith(".")) {
            addDynamic(source.path, status, null, true);
          }
        }
        return;
      }

      if (ts.isCallExpression(node) && isAssetLoadingCallee(node.expression, "fetch")) {
        const argument = node.arguments[0];
        if (argument !== undefined) {
          const staticText = staticExpressionText(argument);
          if (staticText === null) {
            const prefix = dynamicExpressionPrefix(argument);
            if (prefix !== null && /^(?:\/|\.{1,2}\/)/.test(prefix)) {
              addDynamic(source.path, status, prefix);
            }
          }
        }
      }

      if (ts.isTemplateExpression(node)) {
        const head = node.head.text;
        if (head.length > 0 && /^(?:\/|\.{1,2}\/)/.test(head)) {
          addDynamic(source.path, status, head);
        }
        return;
      }

      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const leftStatic = staticExpressionText(node.left);
        const rightStatic = staticExpressionText(node.right);
        if (leftStatic !== null && rightStatic !== null) {
          addReference(source.path, status, leftStatic + rightStatic);
          return;
        }
        if (leftStatic !== null && /^(?:\/|\.{1,2}\/)/.test(leftStatic)) {
          addDynamic(source.path, status, leftStatic);
        }
        return;
      }

      if (isStringValue(node)) {
        const parent = node.parent;
        if (ts.isPropertyAssignment(parent) && parent.name === node) {
          ts.forEachChild(node, visit);
          return;
        }
        if (
          (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isExternalModuleReference(parent))
        ) {
          return;
        }
        if (
          ts.isBinaryExpression(parent)
          && parent.operatorToken.kind === ts.SyntaxKind.PlusToken
        ) {
          return;
        }
        if (ts.isJsxExpression(parent)) {
          ts.forEachChild(node, visit);
          return;
        }
        addReference(source.path, status, node.text);
      }

      ts.forEachChild(node, visit);
    };
    visit(source.sourceFile);

    if (source.fallback !== null) {
      const stripped = source.fallback
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/\/\*[\s\S]*?\*\//g, " ");
      for (const match of stripped.matchAll(/(["'])([^"'\n]+)\1/g)) {
        const value = match[2] ?? "";
        if (value.includes("/") || value.includes(".")) {
          addReference(source.path, livenessOfFile(liveness, source.path), value);
        }
      }
      for (const match of stripped.matchAll(/(?:import|@import)\s*\(?\s*["']([^"']+\.(?:css|scss|sass|less))["']/g)) {
        const stylesheet = resolveImportedStylesheet(root, source.path, match[1] ?? "");
        if (stylesheet !== null) {
          recordCssImporter(stylesheet, source.path, livenessOfFile(liveness, source.path));
        }
      }
    }
  }

  // Discover stylesheets that are named directly by module records (for
  // example side-effect imports the parser does not expose as declarations).
  for (const module of snapshot.modules ?? []) {
    const status = livenessOfFile(liveness, module.file);
    for (const specifier of module.specifiers ?? []) {
      const stylesheet = resolveImportedStylesheet(root, module.file, specifier);
      if (stylesheet === null) continue;
      recordCssImporter(stylesheet, module.file, status);
    }
  }

  // Parse CSS and follow local @import edges. A stylesheet inherits liveness
  // from all of its source importers; an unimported stylesheet is protected.
  const cssQueue = [...cssDiscovered].sort(compareText);
  for (const stylesheet of cssQueue) {
    const importers = cssImporters.get(stylesheet) ?? [];
    cssStatus.set(
      stylesheet,
      importers.length === 0
        ? "live"
        : importers.some((importer) => importer.status === "live") ? "live" : "dead",
    );
  }
  const cssVisited = new Set<string>();
  while (cssQueue.length > 0) {
    const stylesheet = cssQueue.shift() as string;
    if (cssVisited.has(stylesheet)) continue;
    cssVisited.add(stylesheet);
    const text = read(root, stylesheet);
    if (text.length === 0) continue;
    const status = cssStatus.get(stylesheet) ?? "live";
    const stripped = text.replace(/\/\*[\s\S]*?\*\//g, " ");
    for (const match of stripped.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/g)) {
      const value = match[1] ?? match[2] ?? match[3] ?? "";
      if (!value || /^(?:data:|https?:|\/\/|#)/i.test(value)) continue;
      if (value.startsWith("/")) {
        for (const candidate of publicPathCandidates(value, prefixes)) {
          if (publicSet.has(candidate)) references.push({ file: stylesheet, status, path: candidate });
        }
      } else if (value.startsWith(".")) {
        const clean = value.split(/[?#]/, 1)[0] ?? value;
        const resolved = posix.normalize(posix.join(posix.dirname(stylesheet), clean));
        if (resolved.startsWith("public/")) {
          const candidate = resolved.slice("public/".length);
          if (publicSet.has(candidate)) references.push({ file: stylesheet, status, path: candidate });
        } else if (clean.endsWith(".css") && existsSync(join(root, resolved))) {
          recordCssImporter(resolved, stylesheet, status);
          if (!cssVisited.has(resolved) && !cssQueue.includes(resolved)) {
            const previous = cssStatus.get(resolved);
            if (previous !== "live") cssStatus.set(resolved, status);
            cssQueue.push(resolved);
          }
        }
      } else {
        for (const candidate of publicPathCandidates(value, prefixes)) {
          if (publicSet.has(candidate)) references.push({ file: stylesheet, status, path: candidate });
        }
      }
    }
    for (const match of stripped.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']\s*\)?/g)) {
      const specifier = match[1] ?? "";
      if (!specifier || /^(?:data:|https?:|\/\/|#)/i.test(specifier)) continue;
      if (specifier.startsWith("/")) {
        for (const candidate of publicPathCandidates(specifier, prefixes)) {
          if (publicSet.has(candidate)) {
            references.push({ file: stylesheet, status, path: candidate });
            if (candidate.endsWith(".css")) cssDiscovered.add(`public/${candidate}`);
          }
        }
        continue;
      }
      if (!specifier.startsWith(".")) continue;
      const clean = specifier.split(/[?#]/, 1)[0] ?? specifier;
      const resolved = posix.normalize(posix.join(posix.dirname(stylesheet), clean));
      if (resolved.startsWith("public/")) {
        const candidate = resolved.slice("public/".length);
        if (publicSet.has(candidate)) references.push({ file: stylesheet, status, path: candidate });
      } else if (clean.endsWith(".css") && existsSync(join(root, resolved))) {
        recordCssImporter(resolved, stylesheet, status);
        if (!cssVisited.has(resolved) && !cssQueue.includes(resolved)) {
          const previous = cssStatus.get(resolved);
          if (previous !== "live") cssStatus.set(resolved, status);
          cssQueue.push(resolved);
        }
      }
    }
  }

  // Propagate CSS importer liveness through any newly discovered @import edges.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [stylesheet, importers] of [...cssImporters.entries()].sort(([left], [right]) => compareText(left, right))) {
      const status = cssStatus.get(stylesheet);
      if (importers.some((importer) => importer.status === "live") && status !== "live") {
        cssStatus.set(stylesheet, "live");
        changed = true;
      }
    }
    for (const entry of [...cssImporters.entries()].sort(([left], [right]) => compareText(left, right))) {
      const [stylesheet, importers] = entry;
      const status = cssStatus.get(stylesheet);
      if (status === undefined) continue;
      for (const importer of importers) {
        if (importer.status === "dead" && status === "live") {
          importer.status = "live";
          changed = true;
        }
      }
    }
  }
  for (const reference of references) {
    if (!cssVisited.has(reference.file)) continue;
    const status = cssStatus.get(reference.file);
    if (status !== undefined) reference.status = status;
  }

  return { references, dynamic, cssImporters };
}

function assetAnalysis(
  root: string,
  snapshot: SurfaceSnapshot,
  sources: readonly SourceUnit[],
): { candidates: SurfaceCandidate[]; blockers: SurfaceBlocker[] } {
  const files = assetFiles(root);
  if (files.length === 0) return { candidates: [], blockers: [] };
  const publicFiles = files.map((file) => file.slice("public/".length)).sort(compareText);
  const liveness = assetLiveness(snapshot);
  const { references, dynamic } = collectAssetSources(root, snapshot, sources, publicFiles, liveness);

  const blockersByKey = new Map<string, { blocker: SurfaceBlocker; scope: string | null }>();
  for (const access of dynamic) {
    const scope = access.scope;
    const reason = scope === null
      ? "a URL is constructed dynamically; static asset references are incomplete"
      : scope.length === 0
        ? "a dynamic expression can reference any public asset; static asset references are incomplete"
        : `a dynamic expression can reference public assets under ${scope}`;
    const key = `${access.file}\u0000${reason}`;
    if (!blockersByKey.has(key)) {
      blockersByKey.set(key, {
        blocker: { kind: "asset-dynamic-url", file: access.file, reason },
        scope,
      });
    }
  }
  const blockers = [...blockersByKey.values()]
    .map((entry) => entry.blocker)
    .sort((left, right) =>
      compareText(left.kind, right.kind)
      || compareText(left.file, right.file)
      || compareText(left.reason, right.reason));
  const scopes = [...blockersByKey.values()]
    .map((entry) => entry.scope)
    .filter((scope): scope is string | null => scope !== undefined);

  const referencesByPath = new Map<string, AssetReference[]>();
  for (const reference of references) {
    const list = referencesByPath.get(reference.path) ?? [];
    list.push(reference);
    referencesByPath.set(reference.path, list);
  }

  const candidates: SurfaceCandidate[] = [];
  for (const file of files) {
    const relative = file.slice("public/".length);
    if (scopes.some((scope) => scope === null || scope === "" || relative.startsWith(scope))) {
      continue;
    }
    const refs = referencesByPath.get(relative) ?? [];
    const live = [...new Set(refs.filter((ref) => ref.status === "live").map((ref) => ref.file))]
      .sort(compareText);
    if (live.length > 0) continue;
    const dead = [...new Set(refs.filter((ref) => ref.status === "dead").map((ref) => ref.file))]
      .sort(compareText);
    if (dead.length > 0) {
      candidates.push({
        kind: "unused-asset",
        file,
        key: relative,
        line: 1,
        lines: lineCount(read(root, file)),
        detail: `referenced only by dead code (${dead.join(", ")}); live references: none`,
        deadReferrers: dead,
      });
      continue;
    }
    candidates.push({
      kind: "unused-asset",
      file,
      key: relative,
      line: 1,
      lines: lineCount(read(root, file)),
      detail: `no analyzed file references ${relative} from public/`,
    });
  }
  return { candidates, blockers };
}

/**
 * Every file whose content can change the answer. The source files are always
 * included because env and i18n search them for reads; the declaration and
 * asset files are included only for the enabled families.
 */
function surfaceInputs(
  root: string,
  snapshot: SurfaceSnapshot,
  options: SurfaceOptions,
): string[] {
  const inputs = new Set<string>();
  for (const file of snapshot.files) inputs.add(file.path);
  if (options.env === true) {
    for (const file of envFiles(root)) inputs.add(file);
  }
  if (options.i18n === true) {
    for (const file of translationFiles(root)) inputs.add(file);
  }
  if (options.config === true) {
    for (const file of configFiles(root)) {
      inputs.add(file);
      inputs.add(configSchemaPath(file));
    }
  }
  if (options.assets === true) {
    for (const file of assetFiles(root)) inputs.add(file);
    inputs.add("next.config.ts");
    inputs.add("next.config.js");
    inputs.add("next.config.mjs");
    inputs.add("next.config.cjs");
    const stylesheets: string[] = [];
    walk(root, "", MAX_DEPTH, (path) => /\.(?:css|scss|sass|less|styl)$/i.test(path), stylesheets);
    for (const file of stylesheets) inputs.add(file);
  }
  return [...inputs].sort();
}

function surfaceCacheKey(
  root: string,
  inputs: readonly string[],
  snapshot: SurfaceSnapshot,
  options: SurfaceOptions,
): string {
  const hash = createHash("sha256");
  hash.update(`surface\u0000${SURFACE_CACHE_VERSION}\u0000`);
  hash.update(
    JSON.stringify({
      env: options.env === true,
      i18n: options.i18n === true,
      config: options.config === true,
      assets: options.assets === true,
      graphHash: snapshot.graphHash ?? "",
      liveness: options.assets === true
        ? {
            live: snapshot.live ?? null,
            candidates: snapshot.candidates ?? null,
            unusedFiles: snapshot.unusedFiles ?? null,
            symbols: snapshot.symbols ?? null,
            modules: snapshot.modules ?? null,
          }
        : null,
    }),
  );
  for (const path of inputs) {
    hash.update("\u0000");
    hash.update(path);
    hash.update("\u0000");
    hash.update(read(root, path));
  }
  return hash.digest("hex");
}

function surfaceCachePath(cacheDir: string, key: string): string {
  return join(cacheDir, "analyses", "surface", `${key}.json`);
}

function isSurfaceReport(value: unknown): value is SurfaceReport {
  if (typeof value !== "object" || value === null) return false;
  const report = value as SurfaceReport;
  if (!Array.isArray(report.candidates) || !Array.isArray(report.blockers)) return false;
  if (typeof report.summary !== "object" || report.summary === null) return false;
  const summary = report.summary;
  if (
    !(
      typeof summary.env === "number" &&
      typeof summary.i18n === "number" &&
      typeof summary.config === "number" &&
      typeof summary.assets === "number" &&
      typeof summary.blockers === "number"
    )
  ) {
    return false;
  }
  return (
    report.candidates.every(
      (candidate) =>
        typeof candidate.kind === "string" &&
        typeof candidate.file === "string" &&
        typeof candidate.key === "string" &&
        typeof candidate.line === "number" &&
        typeof candidate.lines === "number" &&
        typeof candidate.detail === "string" &&
        (candidate.deadReferrers === undefined
          || (Array.isArray(candidate.deadReferrers)
            && candidate.deadReferrers.every((value) => typeof value === "string"))),
    ) &&
    report.blockers.every(
      (blocker) =>
        typeof blocker.kind === "string" &&
        typeof blocker.file === "string" &&
        typeof blocker.reason === "string",
    )
  );
}

function readSurfaceCache(cacheDir: string, key: string): SurfaceReport | null {
  try {
    const parsed = JSON.parse(
      readFileSync(surfaceCachePath(cacheDir, key), "utf8"),
    ) as {
      schemaVersion?: unknown;
      cacheVersion?: unknown;
      report?: unknown;
    };
    if (
      parsed.schemaVersion !== SURFACE_CACHE_SCHEMA ||
      parsed.cacheVersion !== SURFACE_CACHE_VERSION ||
      !isSurfaceReport(parsed.report)
    ) {
      return null;
    }
    return parsed.report;
  } catch {
    return null;
  }
}

function writeSurfaceCache(cacheDir: string, key: string, report: SurfaceReport): void {
  try {
    const directory = join(cacheDir, "analyses", "surface");
    mkdirSync(directory, { recursive: true });
    const path = surfaceCachePath(cacheDir, key);
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(
      temporary,
      `${JSON.stringify({
        schemaVersion: SURFACE_CACHE_SCHEMA,
        cacheVersion: SURFACE_CACHE_VERSION,
        report,
      })}\n`,
    );
    renameSync(temporary, path);
  } catch {
    // The cache is disposable. A read-only cache directory must not fail the
    // analysis or change its answer.
  }
}

/** Analyze the enabled string-surface families. Every family is opt-in. */
export function analyzeSurface(
  root: string,
  snapshot: SurfaceSnapshot,
  options: SurfaceOptions = {},
): SurfaceReport {
  analysisRoot = root;
  const inputs = surfaceInputs(root, snapshot, options);
  const cacheKey = options.cacheDir
    ? surfaceCacheKey(root, inputs, snapshot, options)
    : null;
  if (options.cacheDir && cacheKey) {
    const cached = readSurfaceCache(options.cacheDir, cacheKey);
    if (cached) return cached;
  }
  const sources = sourceTexts(root, snapshot);
  const env = options.env === true
    ? envAnalysis(root, sources)
    : { candidates: [], blockers: [] };
  const i18n = options.i18n === true
    ? i18nAnalysis(root, sources)
    : { candidates: [], blockers: [] };
  const config = options.config === true
    ? configAnalysis(root, sources)
    : { candidates: [], blockers: [] };
  const assets = options.assets === true
    ? assetAnalysis(root, snapshot, sources)
    : { candidates: [], blockers: [] };
  const candidates = [
    ...env.candidates,
    ...i18n.candidates,
    ...config.candidates,
    ...assets.candidates,
  ].sort((left, right) =>
    compareText(left.file, right.file) ||
    compareText(left.key, right.key) ||
    compareText(left.kind, right.kind));
  const blockers = [...env.blockers, ...i18n.blockers, ...config.blockers, ...assets.blockers]
    .sort((left, right) =>
      compareText(left.kind, right.kind) ||
      compareText(left.file, right.file) ||
      compareText(left.reason, right.reason));
  const report: SurfaceReport = {
    candidates,
    blockers,
    summary: {
      env: env.candidates.length,
      i18n: i18n.candidates.length,
      config: config.candidates.length,
      assets: assets.candidates.length,
      blockers: blockers.length,
    },
  };
  if (options.cacheDir && cacheKey) writeSurfaceCache(options.cacheDir, cacheKey, report);
  return report;
}
