import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";

import { lazyTypeScript } from "@shrike/ts-runtime";
import type * as TypeScript from "typescript";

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
const SURFACE_CACHE_VERSION = "2";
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

/** Pull the executable script out of a framework component before parsing. */
function scriptText(path: string, text: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".astro")) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (match?.[1] !== undefined) return match[1];
  }
  if (lower.endsWith(".vue") || lower.endsWith(".svelte") || lower.endsWith(".astro")) {
    return [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
      .map((match) => match[1] ?? "")
      .join("\n");
  }
  return text;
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

function assetAnalysis(
  root: string,
  sources: { path: string; text: string }[],
): { candidates: SurfaceCandidate[]; blockers: SurfaceBlocker[] } {
  const files = assetFiles(root);
  if (files.length === 0) return { candidates: [], blockers: [] };
  const blockers: SurfaceBlocker[] = [];
  for (const source of sources) {
    if (
      /new URL\(\s*[A-Za-z_$]/.test(source.text) ||
      /import\.meta\.glob/.test(source.text) ||
      /require\.context/.test(source.text)
    ) {
      blockers.push({
        kind: "asset-dynamic-url",
        file: source.path,
        reason: "a URL is constructed dynamically; static asset references are incomplete",
      });
    }
  }
  if (blockers.length > 0) return { candidates: [], blockers };
  const combined = sources.map((source) => source.text).join("\n");
  const candidates: SurfaceCandidate[] = [];
  for (const file of files.sort()) {
    const relative = file.slice("public/".length);
    if (combined.includes(`/${relative}`) || combined.includes(relative)) continue;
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
        typeof candidate.detail === "string",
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
    ? assetAnalysis(root, sources)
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
