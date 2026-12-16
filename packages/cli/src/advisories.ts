/**
 * Opt-in advisory analyses.
 *
 * Import-path consistency (WP-13) and the deferred heuristics (WP-14..18) are
 * source-of-truth and quality lints, not deadness proofs. Every probe is off
 * by default, every finding is an informational diagnostic (`actionable:
 * false`), and none can create a candidate, authorize deletion, or fail a
 * default scan. The probes fail closed when a pattern they cannot reason about
 * is present (dynamic access, spread, mutation, unknown framework version).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";

import {
  TypeScriptUnavailableError,
  typeScriptFrom,
  type TypeScriptModule,
} from "@shrike/ts-runtime";
import type * as TypeScript from "typescript";

import type { ShrikeConfig } from "./config.ts";
import type { DiagnosticLike } from "./diagnostics.ts";
import type { Snapshot } from "./cli-types.ts";

export interface AdvisoryInput {
  root: string;
  snapshot: Snapshot;
  config: ShrikeConfig;
}

interface ParsedFile {
  path: string;
  text: string;
  sourceFile: TypeScript.SourceFile;
}

interface MutableDiagnostic {
  category: string;
  actionable: false;
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
  file?: string;
  span?: { start: number; end: number; line: number; column: number };
}

const CODE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const SKIP_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  ".shrike",
  "dist",
  "build",
  ".next",
  "out",
  ".turbo",
  ".vercel",
  "coverage",
  "vendor",
]);

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Dependency-free glob matcher used for advisory ignore patterns. */
export function advisoryGlobMatches(pattern: string, value: string): boolean {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] ?? "";
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`).test(value);
}

function matchesAny(patterns: readonly string[], value: string): boolean {
  return patterns.some((pattern) => advisoryGlobMatches(pattern, value));
}

function scriptKind(ts: TypeScriptModule, path: string): TypeScript.ScriptKind {
  if (path.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (path.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (path.endsWith(".js") || path.endsWith(".mjs") || path.endsWith(".cjs")) return ts.ScriptKind.JS;
  if (path.endsWith(".json")) return ts.ScriptKind.JSON;
  return ts.ScriptKind.TS;
}

function isCodeFile(path: string): boolean {
  return CODE_EXTENSIONS.some((extension) => path.endsWith(extension));
}

function readText(root: string, path: string): string | null {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return null;
  }
}

class Workspace {
  readonly ts: TypeScriptModule;
  readonly root: string;
  readonly snapshot: Snapshot;
  readonly config: ShrikeConfig;
  readonly liveFiles: Set<string>;
  readonly ignoredPatterns: readonly string[];
  private readonly cache = new Map<string, ParsedFile | null>();

  constructor(root: string, snapshot: Snapshot, config: ShrikeConfig, ts: TypeScriptModule) {
    this.root = root;
    this.snapshot = snapshot;
    this.config = config;
    this.ts = ts;
    this.ignoredPatterns = config.analysis.heuristics.ignore;
    if (snapshot.live.length > 0) {
      this.liveFiles = new Set(
        snapshot.live.map((key) => key.slice(0, key.indexOf("#") < 0 ? undefined : key.indexOf("#"))),
      );
    } else {
      this.liveFiles = new Set(
        snapshot.files
          .map((file) => file.path)
          .filter((path) => !snapshot.unusedFiles.includes(path)),
      );
    }
  }

  /** Parse a live, analyzed, non-generated code file once. */
  parse(path: string): ParsedFile | null {
    if (this.cache.has(path)) return this.cache.get(path) ?? null;
    const record = this.snapshot.files.find((file) => file.path === path);
    if (
      !record
      || record.generated
      || record.parseStatus !== "ok"
      || !isCodeFile(path)
      || !this.liveFiles.has(path)
      || matchesAny(this.ignoredPatterns, path)
    ) {
      this.cache.set(path, null);
      return null;
    }
    const text = readText(this.root, path);
    if (text === null) {
      this.cache.set(path, null);
      return null;
    }
    const sourceFile = this.ts.createSourceFile(
      path,
      text,
      this.ts.ScriptTarget.Latest,
      true,
      scriptKind(this.ts, path),
    );
    const parsed = { path, text, sourceFile };
    this.cache.set(path, parsed);
    return parsed;
  }

  liveParsedFiles(): ParsedFile[] {
    const out: ParsedFile[] = [];
    for (const file of this.snapshot.files) {
      const parsed = this.parse(file.path);
      if (parsed) out.push(parsed);
    }
    return out;
  }
}

function lineColumnAt(parsed: ParsedFile, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < offset && index < parsed.text.length; index += 1) {
    if (parsed.text[index] === "\n") {
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}

function nodeSpan(parsed: ParsedFile, node: TypeScript.Node): NonNullable<MutableDiagnostic["span"]> {
  const start = node.getStart(parsed.sourceFile);
  const end = node.getEnd();
  const { line, column } = lineColumnAt(parsed, start);
  return { start, end, line, column };
}

function offsetSpan(
  parsed: ParsedFile,
  start: number,
  end: number,
): NonNullable<MutableDiagnostic["span"]> {
  const { line, column } = lineColumnAt(parsed, start);
  return { start, end, line, column };
}

function addDiagnostic(
  out: MutableDiagnostic[],
  parsed: ParsedFile,
  node: TypeScript.Node,
  code: string,
  message: string,
): void {
  out.push({
    category: "advisory",
    actionable: false,
    code,
    severity: "warning",
    message,
    file: parsed.path,
    span: nodeSpan(parsed, node),
  });
}

function hasExportModifier(ts: TypeScriptModule, node: TypeScript.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

function exportedLocalNames(ts: TypeScriptModule, sourceFile: TypeScript.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier) continue;
    if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        names.add((element.propertyName ?? element.name).text);
      }
    }
  }
  return names;
}

function topLevelVariableStatement(
  ts: TypeScriptModule,
  declaration: TypeScript.VariableDeclaration,
): TypeScript.VariableStatement | null {
  const list = declaration.parent;
  if (!ts.isVariableDeclarationList(list)) return null;
  const statement = list.parent;
  return ts.isVariableStatement(statement) ? statement : null;
}

function staticPropertyName(ts: TypeScriptModule, name: TypeScript.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return null;
}

function unwrapParens(ts: TypeScriptModule, node: TypeScript.Expression): TypeScript.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

function stripModuleExtension(specifier: string): string {
  let result = specifier.replace(/\.(?:d\.)?(?:[cm]?ts|[cm]?js|jsx|tsx)$/u, "");
  if (result.endsWith("/index")) result = result.slice(0, -"/index".length);
  return result;
}

interface PathMapping {
  pattern: string;
  targetPatterns: string[];
}

interface AliasTable {
  mappings: PathMapping[];
  componentsAliases: Array<{ name: string; specifier: string }>;
  fileSet: Set<string>;
}

function readJsonConfig(ts: TypeScriptModule, root: string, file: string): Record<string, unknown> | null {
  const path = join(root, file);
  if (!existsSync(path)) return null;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const parsed = ts.parseConfigFileTextToJson(path, text);
  const value = parsed.config as unknown;
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function relativeInsideRoot(root: string, absolute: string): string | null {
  const rel = relative(root, absolute).replace(/\\/gu, "/");
  if (rel.length === 0) return "";
  if (rel.startsWith("../") || rel === ".." || rel.startsWith("/")) return null;
  return rel;
}

function loadAliasTable(
  ts: TypeScriptModule,
  root: string,
  config: ShrikeConfig,
  snapshot: Snapshot,
): AliasTable {
  const fileSet = new Set(snapshot.files.map((file) => file.path));
  const mappings: PathMapping[] = [];
  const candidates = [
    ...(config.tsconfig ? [config.tsconfig] : []),
    "jsconfig.json",
  ];
  let loaded: string | null = null;
  for (const file of candidates) {
    if (!existsSync(join(root, file))) continue;
    const json = readJsonConfig(ts, root, file);
    if (!json) continue;
    const compilerOptions = json.compilerOptions;
    if (typeof compilerOptions !== "object" || compilerOptions === null) continue;
    const options = compilerOptions as Record<string, unknown>;
    const configDirectory = dirname(resolve(root, file));
    const baseUrl = typeof options.baseUrl === "string" ? options.baseUrl : ".";
    const baseDirectory = resolve(configDirectory, baseUrl);
    const paths = options.paths;
    if (typeof paths !== "object" || paths === null || Array.isArray(paths)) continue;
    for (const [pattern, rawTargets] of Object.entries(paths as Record<string, unknown>)) {
      if (!Array.isArray(rawTargets)) continue;
      const targets: string[] = [];
      for (const rawTarget of rawTargets) {
        if (typeof rawTarget !== "string") continue;
        const resolved = relativeInsideRoot(root, resolve(baseDirectory, rawTarget));
        if (resolved !== null) targets.push(resolved);
      }
      if (targets.length > 0) mappings.push({ pattern, targetPatterns: targets });
    }
    loaded = file;
    break;
  }
  void loaded;

  const componentsAliases: Array<{ name: string; specifier: string }> = [];
  const componentsPath = join(root, "components.json");
  if (existsSync(componentsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(componentsPath, "utf8")) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const aliases = (parsed as Record<string, unknown>).aliases;
        if (typeof aliases === "object" && aliases !== null && !Array.isArray(aliases)) {
          for (const [name, value] of Object.entries(aliases as Record<string, unknown>)) {
            if (typeof value === "string" && value.length > 0) {
              componentsAliases.push({ name, specifier: value });
            }
          }
        }
      }
    } catch {
      // A malformed components.json only removes optional canonical hints.
    }
  }
  componentsAliases.sort((left, right) => compareText(left.name, right.name));
  mappings.sort((left, right) => compareText(left.pattern, right.pattern));
  return { mappings, componentsAliases, fileSet };
}

function matchPathPattern(pattern: string, value: string): string | null {
  const star = pattern.indexOf("*");
  if (star < 0) return pattern === value ? "" : null;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (value.length < prefix.length + suffix.length) return null;
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return null;
  return value.slice(prefix.length, value.length - suffix.length);
}

function resolveCandidate(
  fileSet: ReadonlySet<string>,
  base: string,
  aliases: AliasTable,
): string | null {
  const normalized = posix.normalize(base).replace(/^\.\//u, "");
  if (normalized === "" || normalized === "." || normalized.startsWith("../")) return null;
  const candidates = [normalized];
  if (/\.(?:[cm]?js|jsx)$/u.test(normalized)) {
    const without = normalized.replace(/\.(?:[cm]?js|jsx)$/u, "");
    for (const extension of [".ts", ".tsx", ".mts", ".cts"]) candidates.push(without + extension);
  }
  for (const extension of RESOLVE_EXTENSIONS) candidates.push(`${normalized}${extension}`);
  for (const extension of RESOLVE_EXTENSIONS) candidates.push(`${normalized}/index${extension}`);
  void aliases;
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

function expandAliasTargets(specifier: string, table: AliasTable): string[] {
  const expanded: string[] = [];
  for (const mapping of table.mappings) {
    const captured = matchPathPattern(mapping.pattern, specifier);
    if (captured === null) continue;
    for (const targetPattern of mapping.targetPatterns) {
      const substituted = targetPattern.includes("*")
        ? targetPattern.replace("*", captured)
        : targetPattern;
      const normalized = posix.normalize(substituted).replace(/^\.\//u, "");
      if (normalized && !normalized.startsWith("../")) expanded.push(normalized);
    }
  }
  return expanded;
}

function resolveSpecifier(
  specifier: string,
  fromFile: string,
  table: AliasTable,
): string | null {
  if (specifier.startsWith(".")) {
    const base = posix.join(posix.dirname(fromFile), specifier);
    return resolveCandidate(table.fileSet, base, table);
  }
  if (specifier.startsWith("/")) return null;
  for (const base of expandAliasTargets(specifier, table)) {
    const resolved = resolveCandidate(table.fileSet, base, table);
    if (resolved) return resolved;
  }
  return null;
}

function tsconfigAliasCandidates(target: string, table: AliasTable): Array<{ specifier: string; wildcard: boolean }> {
  const candidates: Array<{ specifier: string; wildcard: boolean }> = [];
  for (const mapping of table.mappings) {
    for (const targetPattern of mapping.targetPatterns) {
      if (mapping.pattern.includes("*")) {
        if (!targetPattern.includes("*")) continue;
        const star = targetPattern.indexOf("*");
        const prefix = targetPattern.slice(0, star);
        const suffix = targetPattern.slice(star + 1);
        if (target.length < prefix.length + suffix.length) continue;
        if (!target.startsWith(prefix) || !target.endsWith(suffix)) continue;
        const captured = target.slice(prefix.length, target.length - suffix.length);
        const raw = mapping.pattern.replace("*", captured);
        const specifier = stripModuleExtension(raw);
        if (specifier.length > 0) candidates.push({ specifier, wildcard: true });
      } else {
        for (const base of [targetPattern]) {
          const resolved = resolveCandidate(table.fileSet, base, table);
          if (resolved === target) candidates.push({ specifier: mapping.pattern, wildcard: false });
        }
      }
    }
  }
  return candidates;
}

function componentsAliasCandidates(target: string, table: AliasTable): string[] {
  const candidates: string[] = [];
  for (const alias of table.componentsAliases) {
    for (const base of expandAliasTargets(alias.specifier, table)) {
      const cleanBase = stripModuleExtension(base).replace(/\/$/u, "");
      const resolvedBaseFile = resolveCandidate(table.fileSet, base, table);
      if (resolvedBaseFile === target) {
        candidates.push(alias.specifier);
        continue;
      }
      if (target === cleanBase) {
        candidates.push(alias.specifier);
        continue;
      }
      if (target.startsWith(`${cleanBase}/`)) {
        const remainder = stripModuleExtension(target.slice(cleanBase.length + 1));
        candidates.push(`${alias.specifier.replace(/\/$/u, "")}/${remainder}`);
      }
    }
  }
  return candidates;
}

function canonicalSpecifier(target: string, table: AliasTable): string | null {
  const unique = (values: readonly string[]): string | null => {
    const distinct = [...new Set(values)].sort(compareText);
    return distinct.length === 1 ? distinct[0] ?? null : null;
  };
  const componentCandidates = componentsAliasCandidates(target, table);
  if (componentCandidates.length > 0) return unique(componentCandidates);
  const all = tsconfigAliasCandidates(target, table);
  const wildcard = all.filter((entry) => entry.wildcard).map((entry) => entry.specifier);
  if (wildcard.length > 0) return unique(wildcard);
  const exact = all.filter((entry) => !entry.wildcard).map((entry) => entry.specifier);
  return unique(exact);
}

interface ImportEntry {
  file: string;
  specifier: string;
  canonical: string;
  target: string;
  node: TypeScript.Node;
  parsed: ParsedFile;
  reExport: boolean;
}

function collectImportEntries(
  workspace: Workspace,
  parsed: ParsedFile,
  table: AliasTable,
  ignore: readonly string[],
): ImportEntry[] {
  const ts = workspace.ts;
  const entries: ImportEntry[] = [];
  const record = workspace.snapshot.files.find((file) => file.path === parsed.path);
  const publicApi = record?.publicApi === true;
  const handle = (
    specifierNode: TypeScript.StringLiteralLike,
    node: TypeScript.Node,
    reExport: boolean,
  ): void => {
    if (reExport && publicApi) return;
    const specifier = specifierNode.text;
    const target = resolveSpecifier(specifier, parsed.path, table);
    if (!target) return;
    if (matchesAny(ignore, target) || matchesAny(ignore, parsed.path)) return;
    const canonical = canonicalSpecifier(target, table);
    if (!canonical) return;
    entries.push({
      file: parsed.path,
      specifier,
      canonical,
      target,
      node,
      parsed,
      reExport,
    });
  };
  const visit = (node: TypeScript.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      handle(node.moduleSpecifier, node, false);
    } else if (
      ts.isExportDeclaration(node)
      && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier)
    ) {
      handle(node.moduleSpecifier, node, true);
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length > 0
    ) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteral(argument)) handle(argument, node, false);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const literal = node.argument.literal;
      if (ts.isStringLiteral(literal)) handle(literal, node, false);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed.sourceFile);
  return entries;
}

/** WP-13: report non-canonical local import spellings when an alias is configured. */
export function analyzeImportPaths(
  workspace: Workspace,
  config: ShrikeConfig,
): MutableDiagnostic[] {
  const table = loadAliasTable(workspace.ts, workspace.root, config, workspace.snapshot);
  if (table.mappings.length === 0) return [];
  const ignore = config.analysis.imports.ignore;
  const byTarget = new Map<string, ImportEntry[]>();
  for (const parsed of workspace.liveParsedFiles()) {
    for (const entry of collectImportEntries(workspace, parsed, table, ignore)) {
      const list = byTarget.get(entry.target) ?? [];
      list.push(entry);
      byTarget.set(entry.target, list);
    }
  }
  const diagnostics: MutableDiagnostic[] = [];
  const targets = [...byTarget.keys()].sort(compareText);
  for (const target of targets) {
    const entries = byTarget.get(target) ?? [];
    const spellings = new Set(entries.map((entry) => entry.specifier));
    if (spellings.size < 2) continue;
    for (const entry of entries) {
      if (entry.specifier === entry.canonical) continue;
      diagnostics.push({
        category: "imports",
        actionable: false,
        code: "inconsistent_import_path",
        severity: "warning",
        message:
          `import "${entry.specifier}" resolves to ${target}; ` +
          `use the configured alias "${entry.canonical}"`,
        file: entry.file,
        span: entry.reExport
          ? nodeSpan(entry.parsed, entry.node)
          : nodeSpan(entry.parsed, entry.node),
      });
    }
  }
  return diagnostics;
}

/** WP-14: local object properties never read, and accepted-but-ignored props. */
export function analyzePropertyLiveness(workspace: Workspace): MutableDiagnostic[] {
  const ts = workspace.ts;
  const diagnostics: MutableDiagnostic[] = [];
  for (const parsed of workspace.liveParsedFiles()) {
    const sourceFile = parsed.sourceFile;
    const exportedLocals = exportedLocalNames(ts, sourceFile);
    const candidates = new Map<string, {
      name: string;
      declaration: TypeScript.VariableDeclaration;
      object: TypeScript.ObjectLiteralExpression;
      properties: Map<string, TypeScript.PropertyName>;
      reads: Set<string>;
      escaped: boolean;
      dynamic: boolean;
    }>();
    for (const statement of sourceFile.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      if (hasExportModifier(ts, statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        const name = declaration.name.text;
        if (exportedLocals.has(name)) continue;
        const initializer = declaration.initializer && unwrapParens(ts, declaration.initializer);
        if (!initializer || !ts.isObjectLiteralExpression(initializer)) continue;
        const properties = new Map<string, TypeScript.PropertyName>();
        let valid = true;
        for (const property of initializer.properties) {
          if (!ts.isPropertyAssignment(property) || ts.isComputedPropertyName(property.name)) {
            valid = false;
            break;
          }
          const propertyName = staticPropertyName(ts, property.name);
          if (!propertyName || properties.has(propertyName)) {
            valid = false;
            break;
          }
          properties.set(propertyName, property.name);
        }
        if (!valid || properties.size === 0) continue;
        candidates.set(name, {
          name,
          declaration,
          object: initializer,
          properties,
          reads: new Set<string>(),
          escaped: false,
          dynamic: false,
        });
      }
    }

    if (candidates.size > 0) {
      const visit = (node: TypeScript.Node, parent: TypeScript.Node | undefined): void => {
        if (ts.isIdentifier(node)) {
          const candidate = candidates.get(node.text);
          if (candidate && node !== candidate.declaration.name) {
            const isDeclarationName = parent
              && (ts.isPropertyAssignment(parent) || ts.isPropertyAccessExpression(parent))
              && (parent as TypeScript.PropertyAssignment | TypeScript.PropertyAccessExpression).name === node;
            const isBindingName = parent && ts.isBindingElement(parent) && parent.name === node;
            if (!isDeclarationName && !isBindingName) {
              if (
                parent
                && ts.isPropertyAccessExpression(parent)
                && parent.expression === node
              ) {
                candidate.reads.add(parent.name.text);
              } else if (
                parent
                && ts.isElementAccessExpression(parent)
                && parent.expression === node
              ) {
                const argument = parent.argumentExpression;
                if (argument && (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))) {
                  candidate.reads.add(argument.text);
                } else {
                  candidate.dynamic = true;
                }
              } else if (
                parent
                && ts.isVariableDeclaration(parent)
                && parent.initializer === node
                && ts.isObjectBindingPattern(parent.name)
              ) {
                for (const element of parent.name.elements) {
                  if (element.dotDotDotToken || ts.isObjectBindingPattern(element.name) || ts.isArrayBindingPattern(element.name)) {
                    candidate.escaped = true;
                    continue;
                  }
                  const propertyName = element.propertyName ?? element.name;
                  const name = staticPropertyName(ts, propertyName);
                  if (name) candidate.reads.add(name);
                  else candidate.dynamic = true;
                }
              } else if (
                parent
                && ts.isShorthandPropertyAssignment(parent)
              ) {
                candidate.escaped = true;
              } else if (
                parent
                && ts.isJsxExpression(parent)
              ) {
                candidate.escaped = true;
              } else {
                candidate.escaped = true;
              }
            }
          }
        }
        ts.forEachChild(node, (child) => visit(child, node));
      };
      visit(sourceFile, undefined);
      for (const candidate of [...candidates.values()].sort((left, right) =>
        compareText(left.name, right.name))) {
        if (candidate.escaped || candidate.dynamic) continue;
        for (const [propertyName, nameNode] of [...candidate.properties.entries()].sort(([left], [right]) =>
          compareText(left, right))) {
          if (candidate.reads.has(propertyName)) continue;
          diagnostics.push({
            category: "advisory",
            actionable: false,
            code: "unused_object_property",
            severity: "warning",
            message: `property "${propertyName}" of local object "${candidate.name}" is never read`,
            file: parsed.path,
            span: nodeSpan(parsed, nameNode),
          });
        }
      }
    }

    // Component props accepted by destructuring but never referenced in the body.
    const components: Array<{
      name: string;
      node: TypeScript.Node;
      nameNode: TypeScript.Node;
      body: TypeScript.ConciseBody;
      binding: TypeScript.ObjectBindingPattern;
    }> = [];
    for (const statement of sourceFile.statements) {
      if (hasExportModifier(ts, statement)) continue;
      if (ts.isFunctionDeclaration(statement) && statement.name && /^[A-Z]/u.test(statement.name.text)) {
        if (exportedLocals.has(statement.name.text)) continue;
        const parameter = statement.parameters[0];
        if (parameter && ts.isObjectBindingPattern(parameter.name) && statement.body) {
          components.push({
            name: statement.name.text,
            node: statement,
            nameNode: statement.name,
            body: statement.body,
            binding: parameter.name,
          });
        }
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name) || !/^[A-Z]/u.test(declaration.name.text)) continue;
          if (exportedLocals.has(declaration.name.text)) continue;
          const initializer = declaration.initializer && unwrapParens(ts, declaration.initializer);
          if (!initializer || (!ts.isArrowFunction(initializer) && !ts.isFunctionExpression(initializer))) continue;
          const parameter = initializer.parameters[0];
          if (!parameter || !ts.isObjectBindingPattern(parameter.name)) continue;
          components.push({
            name: declaration.name.text,
            node: initializer,
            nameNode: declaration.name,
            body: initializer.body,
            binding: parameter.name,
          });
        }
      }
    }
    for (const component of components) {
      let escaped = false;
      let hasJsxUse = false;
      const visitComponentRefs = (node: TypeScript.Node): void => {
        if (ts.isIdentifier(node) && node.text === component.name && node !== component.nameNode) {
          const parent = node.parent;
          if (
            (ts.isJsxOpeningElement(parent)
              || ts.isJsxSelfClosingElement(parent)
              || ts.isJsxClosingElement(parent))
            && parent.tagName === node
          ) {
            hasJsxUse = true;
          } else {
            escaped = true;
          }
        }
        ts.forEachChild(node, visitComponentRefs);
      };
      visitComponentRefs(sourceFile);
      if (escaped || !hasJsxUse) continue;
      if (component.binding.elements.some((element) => element.dotDotDotToken)) continue;
      let spreads = false;
      const visitSpreads = (node: TypeScript.Node): void => {
        if (ts.isJsxSpreadAttribute(node) || ts.isSpreadAssignment(node)) {
          spreads = true;
          return;
        }
        ts.forEachChild(node, visitSpreads);
      };
      visitSpreads(component.body);
      if (spreads) continue;
      const bodyIdentifiers = new Set<string>();
      const bindingNodes = new Set<TypeScript.Node>();
      const props: Array<{ propertyName: string; localName: string; nameNode: TypeScript.Node }> = [];
      for (const element of component.binding.elements) {
        if (element.dotDotDotToken || !ts.isIdentifier(element.name)) {
          spreads = true;
          break;
        }
        bindingNodes.add(element.name);
        if (element.propertyName) {
          const propName = ts.isIdentifier(element.propertyName) || ts.isStringLiteral(element.propertyName)
            ? element.propertyName.text
            : null;
          if (!propName) {
            spreads = true;
            break;
          }
          props.push({ propertyName: propName, localName: element.name.text, nameNode: element.propertyName });
        } else {
          props.push({
            propertyName: element.name.text,
            localName: element.name.text,
            nameNode: element.name,
          });
        }
      }
      if (spreads) continue;
      const visitBody = (node: TypeScript.Node): void => {
        if (ts.isIdentifier(node) && !bindingNodes.has(node)) bodyIdentifiers.add(node.text);
        ts.forEachChild(node, visitBody);
      };
      visitBody(component.body);
      for (const prop of props) {
        if (bodyIdentifiers.has(prop.localName)) continue;
        diagnostics.push({
          category: "advisory",
          actionable: false,
          code: "ignored_component_prop",
          severity: "warning",
          message: `component "${component.name}" accepts prop "${prop.propertyName}" but never reads it`,
          file: parsed.path,
          span: nodeSpan(parsed, prop.nameNode),
        });
      }
    }
  }
  return diagnostics;
}

/** WP-15: parallel object literals keyed by the same literal key set. */
export function analyzeParallelKeyedLiterals(
  workspace: Workspace,
  minKeys: number,
): MutableDiagnostic[] {
  const ts = workspace.ts;
  interface KeyedLiteral {
    parsed: ParsedFile;
    node: TypeScript.ObjectLiteralExpression;
    keys: string[];
  }
  const groups = new Map<string, KeyedLiteral[]>();
  for (const parsed of workspace.liveParsedFiles()) {
    const visit = (node: TypeScript.Node): void => {
      if (
        ts.isObjectLiteralExpression(node)
        && node.parent
        && ts.isVariableDeclaration(node.parent)
        && node.parent.initializer === node
      ) {
        const keys: string[] = [];
        let valid = true;
        for (const property of node.properties) {
          if (ts.isPropertyAssignment(property) && !ts.isComputedPropertyName(property.name)) {
            const name = staticPropertyName(ts, property.name);
            if (name === null) {
              valid = false;
              break;
            }
            keys.push(name);
          } else if (ts.isShorthandPropertyAssignment(property)) {
            keys.push(property.name.text);
          } else {
            valid = false;
            break;
          }
        }
        if (valid && keys.length >= minKeys && new Set(keys).size === keys.length) {
          const signature = [...keys].sort(compareText).join("\u0000");
          const list = groups.get(signature) ?? [];
          list.push({ parsed, node, keys: [...keys].sort(compareText) });
          groups.set(signature, list);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed.sourceFile);
  }
  const diagnostics: MutableDiagnostic[] = [];
  for (const [signature, entries] of groups) {
    if (entries.length < 2) continue;
    const sorted = entries.sort((left, right) =>
      compareText(left.parsed.path, right.parsed.path)
      || left.node.getStart(left.parsed.sourceFile) - right.node.getStart(right.parsed.sourceFile));
    const first = sorted[0];
    if (!first) continue;
    const keys = signature.split("\u0000");
    const locations = sorted.map((entry) => {
      const { line } = lineColumnAt(entry.parsed, entry.node.getStart(entry.parsed.sourceFile));
      return `${entry.parsed.path}:${line}`;
    });
    diagnostics.push({
      category: "advisory",
      actionable: false,
      code: "parallel_keyed_literals",
      severity: "warning",
      message:
        `${sorted.length} object literals share keys (${keys.join(", ")}): ` +
        `${locations.join(", ")}; consider one source-of-truth map`,
      file: first.parsed.path,
      span: nodeSpan(first.parsed, first.node),
    });
  }
  return diagnostics;
}

function returnedExpressionOf(
  ts: TypeScriptModule,
  fn: TypeScript.FunctionLikeDeclarationBase,
): TypeScript.Expression | null {
  if (!fn.body) return null;
  if (!ts.isBlock(fn.body)) return fn.body;
  if (fn.body.statements.length !== 1) return null;
  const statement = fn.body.statements[0];
  if (!statement || !ts.isReturnStatement(statement) || !statement.expression) return null;
  return statement.expression;
}

function isNoopSubscribe(ts: TypeScriptModule, expression: TypeScript.Expression): boolean {
  const fn = unwrapParens(ts, expression);
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false;
  if (fn.parameters.length > 1) return false;
  const returned = returnedExpressionOf(ts, fn);
  if (!returned) return false;
  const inner = unwrapParens(ts, returned);
  if (!ts.isArrowFunction(inner) && !ts.isFunctionExpression(inner)) return false;
  if (!inner.body) return false;
  if (ts.isBlock(inner.body)) {
    const statements = inner.body.statements;
    if (statements.length === 0) return true;
    const only = statements[0];
    return statements.length === 1
      && only !== undefined
      && ts.isReturnStatement(only)
      && !only.expression;
  }
  return inner.body.kind === ts.SyntaxKind.UndefinedKeyword
    || (ts.isIdentifier(inner.body) && inner.body.text === "undefined")
    || (ts.isVoidExpression(inner.body));
}

function immutableLiteral(ts: TypeScriptModule, node: TypeScript.Expression): boolean {
  const expression = unwrapParens(ts, node);
  if (
    ts.isStringLiteral(expression)
    || ts.isNoSubstitutionTemplateLiteral(expression)
    || ts.isNumericLiteral(expression)
    || ts.isBigIntLiteral(expression)
    || expression.kind === ts.SyntaxKind.TrueKeyword
    || expression.kind === ts.SyntaxKind.FalseKeyword
    || expression.kind === ts.SyntaxKind.NullKeyword
  ) return true;
  if (ts.isPrefixUnaryExpression(expression) && immutableLiteral(ts, expression.operand)) return true;
  if (ts.isArrayLiteralExpression(expression)) {
    return expression.elements.every((element) => ts.isExpression(element) && immutableLiteral(ts, element));
  }
  if (ts.isObjectLiteralExpression(expression)) {
    return expression.properties.every((property) =>
      ts.isPropertyAssignment(property)
      && !ts.isComputedPropertyName(property.name)
      && immutableLiteral(ts, property.initializer));
  }
  return false;
}

/** WP-16: useSyncExternalStore with a literal no-op subscribe and constant snapshot. */
export function analyzeFakeExternalStores(workspace: Workspace): MutableDiagnostic[] {
  const ts = workspace.ts;
  const diagnostics: MutableDiagnostic[] = [];
  for (const parsed of workspace.liveParsedFiles()) {
    const sourceFile = parsed.sourceFile;
    const localNames = new Set<string>();
    const namespaces = new Set<string>();
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      if (statement.moduleSpecifier.text !== "react") continue;
      const clause = statement.importClause;
      if (!clause) continue;
      if (clause.name) namespaces.add(clause.name.text);
      const bindings = clause.namedBindings;
      if (!bindings) continue;
      if (ts.isNamespaceImport(bindings)) {
        namespaces.add(bindings.name.text);
      } else if (ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const imported = (element.propertyName ?? element.name).text;
          if (imported === "useSyncExternalStore") localNames.add(element.name.text);
        }
      }
    }
    const topLevelFunctions = new Map<string, TypeScript.FunctionDeclaration>();
    const topLevelConstants = new Map<string, {
      declaration: TypeScript.VariableDeclaration;
      statement: TypeScript.VariableStatement;
      exported: boolean;
    }>();
    for (const statement of sourceFile.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        topLevelFunctions.set(statement.name.text, statement);
      } else if (ts.isVariableStatement(statement)) {
        const exported = hasExportModifier(ts, statement);
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) {
            topLevelConstants.set(declaration.name.text, { declaration, statement, exported });
          }
        }
      }
    }
    const resolveSnapshotValue = (
      expression: TypeScript.Expression,
    ): { name: string; declaration: TypeScript.VariableDeclaration; statement: TypeScript.VariableStatement; exported: boolean } | null => {
      let fn: TypeScript.FunctionLikeDeclarationBase | null = null;
      const candidate = unwrapParens(ts, expression);
      if (ts.isArrowFunction(candidate) || ts.isFunctionExpression(candidate)) {
        fn = candidate;
      } else if (ts.isIdentifier(candidate)) {
        fn = topLevelFunctions.get(candidate.text) ?? null;
      }
      if (!fn) return null;
      const returned = returnedExpressionOf(ts, fn);
      if (!returned) return null;
      const id = unwrapParens(ts, returned);
      if (!ts.isIdentifier(id)) return null;
      const constant = topLevelConstants.get(id.text);
      if (!constant) return null;
      if (!constant.declaration.initializer) return null;
      if (!immutableLiteral(ts, constant.declaration.initializer)) return null;
      return { name: id.text, ...constant };
    };
    const isMutated = (
      valueName: string,
      declaration: TypeScript.VariableDeclaration,
      statement: TypeScript.VariableStatement,
    ): boolean => {
      let mutated = false;
      const visit = (node: TypeScript.Node): void => {
        if (mutated) return;
        if (ts.isIdentifier(node) && node.text === valueName) {
          const inDeclaration = node === declaration.name;
          if (!inDeclaration) {
            const parent = node.parent;
            if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === node) {
              const grandparent = parent.parent;
              if (
                grandparent
                && ts.isCallExpression(grandparent)
                && grandparent.expression === parent
              ) {
                mutated = true;
              } else if (
                grandparent
                && ts.isBinaryExpression(grandparent)
                && grandparent.left === parent
                && grandparent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
                && grandparent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
              ) {
                mutated = true;
              } else if (
                grandparent
                && (ts.isPrefixUnaryExpression(grandparent) || ts.isPostfixUnaryExpression(grandparent))
              ) {
                mutated = true;
              }
            } else if (
              parent
              && ts.isBinaryExpression(parent)
              && parent.left === node
              && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
              && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
            ) {
              mutated = true;
            } else if (parent && (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent))) {
              mutated = true;
            } else if (parent && ts.isReturnStatement(parent)) {
              // The getSnapshot return itself is a read.
            } else if (
              parent
              && (ts.isArrowFunction(parent) || ts.isFunctionExpression(parent))
              && parent.body === node
            ) {
              // Concise getSnapshot return.
            } else if (parent && ts.isParenthesizedExpression(parent)) {
              // Unwrapped by the caller.
            } else {
              mutated = true;
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(statement.parent);
      return mutated;
    };
    const visit = (node: TypeScript.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        let isHook = false;
        if (ts.isIdentifier(callee) && localNames.has(callee.text)) isHook = true;
        if (
          ts.isPropertyAccessExpression(callee)
          && ts.isIdentifier(callee.expression)
          && namespaces.has(callee.expression.text)
          && callee.name.text === "useSyncExternalStore"
        ) isHook = true;
        if (isHook && node.arguments.length >= 2) {
          const subscribe = node.arguments[0];
          const getSnapshot = node.arguments[1];
          if (subscribe && getSnapshot && isNoopSubscribe(ts, subscribe)) {
            const snapshot = resolveSnapshotValue(getSnapshot);
            if (snapshot && !snapshot.exported && !isMutated(snapshot.name, snapshot.declaration, snapshot.statement)) {
              diagnostics.push({
                category: "advisory",
                actionable: false,
                code: "fake_external_store",
                severity: "warning",
                message:
                  `useSyncExternalStore has a no-op subscribe and constant snapshot "${snapshot.name}"; ` +
                  "the store can never update",
                file: parsed.path,
                span: nodeSpan(parsed, node),
              });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return diagnostics;
}

/** WP-17: repeated long string literals, advisory source-of-truth lint. */
export function analyzeDuplicateConstants(
  workspace: Workspace,
  minLength: number,
  minOccurrences: number,
  ignoreValues: readonly string[],
): MutableDiagnostic[] {
  const ts = workspace.ts;
  const ignored = new Set(ignoreValues);
  const occurrences = new Map<string, Array<{ parsed: ParsedFile; node: TypeScript.StringLiteralLike }>>();
  for (const parsed of workspace.liveParsedFiles()) {
    const visit = (node: TypeScript.Node): void => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const parent = node.parent;
        const skip =
          parent
          && (
            ts.isImportDeclaration(parent)
            || ts.isExportDeclaration(parent)
            || ts.isExternalModuleReference(parent)
            || ts.isImportTypeNode(parent)
            || (ts.isPropertyAssignment(parent) && parent.name === node)
            || (ts.isCallExpression(parent)
              && parent.arguments[0] === node
              && ts.isIdentifier(parent.expression)
              && parent.expression.text === "require")
            || (ts.isExpressionStatement(parent) && parent.expression === node
              && /^use (?:client|server|strict)$/u.test(node.text))
          );
        if (!skip && node.text.length >= minLength && !ignored.has(node.text)) {
          const list = occurrences.get(node.text) ?? [];
          list.push({ parsed, node });
          occurrences.set(node.text, list);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed.sourceFile);
  }
  const diagnostics: MutableDiagnostic[] = [];
  for (const [value, entries] of [...occurrences.entries()].sort(([left], [right]) =>
    compareText(left, right))) {
    if (entries.length < minOccurrences) continue;
    const sorted = entries.sort((left, right) =>
      compareText(left.parsed.path, right.parsed.path)
      || left.node.getStart(left.parsed.sourceFile) - right.node.getStart(right.parsed.sourceFile));
    const first = sorted[0];
    if (!first) continue;
    const files = [...new Set(sorted.map((entry) => entry.parsed.path))].sort(compareText);
    const shown = value.length > 60 ? `${value.slice(0, 57)}...` : value;
    diagnostics.push({
      category: "advisory",
      actionable: false,
      code: "duplicated_constant",
      severity: "info",
      message:
        `string literal ${JSON.stringify(shown)} appears ${sorted.length} times across ` +
        `${files.length} file(s); consider a shared constant`,
      file: first.parsed.path,
      span: nodeSpan(first.parsed, first.node),
    });
  }
  return diagnostics;
}

const TAILWIND_COMMON_UTILITIES = new Set([
  "antialiased", "appearance-none", "aspect-auto", "aspect-square", "aspect-video",
  "basis-auto", "block", "break-all", "break-keep", "break-normal", "break-words",
  "capitalize", "collapse", "container", "contents", "decoration-solid",
  "flex", "flex-1", "flex-auto", "flex-col", "flex-initial", "flex-none", "flex-row",
  "flex-wrap", "font-bold", "font-medium", "font-mono", "font-normal", "font-semibold",
  "grow", "grow-0", "hidden", "inline", "inline-block", "inline-flex", "inline-grid",
  "italic", "line-through", "list-none", "lowercase", "not-sr-only", "nowrap",
  "no-underline", "normal-case", "outline-none", "overline", "relative", "absolute",
  "fixed", "static", "sticky", "shrink", "shrink-0", "sr-only", "table", "truncate",
  "underline", "uppercase", "visible", "invisible",
]);
const TAILWIND_TEXT_WRAP = new Set(["text-balance", "text-pretty", "text-wrap", "text-nowrap"]);

interface TailwindVersion {
  major: number;
  minor: number;
}

function detectTailwindVersion(root: string): TailwindVersion | null {
  const path = join(root, "package.json");
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const entries = parsed[section];
      if (typeof entries !== "object" || entries === null || Array.isArray(entries)) continue;
      const raw = (entries as Record<string, unknown>).tailwindcss;
      if (typeof raw !== "string") continue;
      const match = /(\d+)\.(\d+)/u.exec(raw);
      if (match) {
        return { major: Number.parseInt(match[1] ?? "0", 10), minor: Number.parseInt(match[2] ?? "0", 10) };
      }
      const majorMatch = /(\d+)/u.exec(raw);
      if (majorMatch) return { major: Number.parseInt(majorMatch[1] ?? "0", 10), minor: 0 };
    }
  } catch {
    return null;
  }
  return null;
}

function tailwindCoreUtilities(version: TailwindVersion): Set<string> | null {
  if (version.major === 4) {
    return new Set([...TAILWIND_COMMON_UTILITIES, ...TAILWIND_TEXT_WRAP]);
  }
  if (version.major === 3) {
    const set = new Set(TAILWIND_COMMON_UTILITIES);
    if (version.minor >= 4) for (const name of TAILWIND_TEXT_WRAP) set.add(name);
    return set;
  }
  return null;
}

function stripCssComments(text: string): string {
  let output = "";
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("/*", index);
    if (start < 0) {
      output += text.slice(index);
      break;
    }
    output += text.slice(index, start);
    const end = text.indexOf("*/", start + 2);
    const stop = end < 0 ? text.length : end + 2;
    output += text.slice(start, stop).replace(/[^\n]/gu, " ");
    index = stop;
  }
  return output;
}

function collectCssFiles(root: string, snapshot: Snapshot, ignore: readonly string[]): string[] {
  const found = new Set<string>();
  for (const file of snapshot.files) {
    if (file.path.endsWith(".css")) found.add(file.path);
  }
  const walk = (relativePath: string, depth: number): void => {
    if (depth < 0) return;
    let entries;
    try {
      entries = readdirSync(relativePath.length === 0 ? root : join(root, relativePath), {
        withFileTypes: true,
      });
    } catch {
      return;
    }
    entries.sort((left, right) => compareText(left.name, right.name));
    for (const entry of entries) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      const path = relativePath.length === 0 ? entry.name : `${relativePath}/${entry.name}`;
      if (matchesAny(ignore, path) || matchesAny(ignore, `${path}/**`)) continue;
      if (entry.isDirectory()) {
        walk(path, depth - 1);
      } else if (entry.isFile() && entry.name.endsWith(".css")) {
        found.add(path);
      }
    }
  };
  walk("", 8);
  return [...found].sort(compareText);
}

/** WP-18: project CSS rules that redefine known Tailwind core utilities. */
export function analyzeTailwindUtilityShadow(
  root: string,
  snapshot: Snapshot,
  config: ShrikeConfig,
): MutableDiagnostic[] {
  const version = detectTailwindVersion(root);
  if (!version) return [];
  const core = tailwindCoreUtilities(version);
  if (!core) return [];
  const ignored = new Set(
    config.analysis.heuristics.shadowedTailwindIgnore.map((name) => name.replace(/^\./u, "")),
  );
  const ignorePaths = config.analysis.heuristics.ignore;
  const diagnostics: MutableDiagnostic[] = [];
  for (const path of collectCssFiles(root, snapshot, ignorePaths)) {
    if (matchesAny(ignorePaths, path)) continue;
    const text = readText(root, path);
    if (text === null) continue;
    const cleaned = stripCssComments(text);
    const seen = new Set<string>();
    let preludeStart = 0;
    let index = 0;
    const handlePrelude = (end: number): void => {
      const rawPrelude = cleaned.slice(preludeStart, end);
      const leading = rawPrelude.length - rawPrelude.trimStart().length;
      const prelude = rawPrelude.trim();
      const absoluteStart = preludeStart + leading;
      preludeStart = end;
      if (prelude.length === 0 || prelude.startsWith("@")) return;
      const pattern = /\.(-?[A-Za-z_][A-Za-z0-9_-]*)/gu;
      for (const match of prelude.matchAll(pattern)) {
        const name = match[1];
        if (!name || !core.has(name) || ignored.has(name) || seen.has(name)) continue;
        seen.add(name);
        const matchOffset = absoluteStart + (match.index ?? 0);
        const matchSpan = offsetSpan(
          { path, text, sourceFile: null as unknown as TypeScript.SourceFile },
          matchOffset,
          matchOffset + name.length + 1,
        );
        diagnostics.push({
          category: "advisory",
          actionable: false,
          code: "shadowed_tailwind_utility",
          severity: "warning",
          message:
            `custom .${name} rule redefines Tailwind ${version.major} core utility .${name}; ` +
            "rename the custom class or scope the override",
          file: path,
          span: matchSpan,
        });
      }
    };
    while (index < cleaned.length) {
      const char = cleaned[index];
      if (char === '"' || char === "'") {
        const quote = char;
        index += 1;
        while (index < cleaned.length && cleaned[index] !== quote) {
          if (cleaned[index] === "\\") index += 1;
          index += 1;
        }
        index += 1;
        continue;
      }
      if (char === "{") {
        handlePrelude(index);
        index += 1;
        preludeStart = index;
        continue;
      }
      if (char === "}" || char === ";") {
        preludeStart = index + 1;
      }
      index += 1;
    }
  }
  return diagnostics;
}

function compareDiagnostics(left: MutableDiagnostic, right: MutableDiagnostic): number {
  return compareText(left.file ?? "", right.file ?? "")
    || (left.span?.start ?? -1) - (right.span?.start ?? -1)
    || compareText(left.code, right.code)
    || compareText(left.message, right.message);
}

/** Run every advisory analysis that the configuration explicitly enabled. */
export async function analyzeAdvisories(input: AdvisoryInput): Promise<DiagnosticLike[]> {
  const { root, snapshot, config } = input;
  const importsEnabled = config.analysis.imports.enabled;
  const heuristics = config.analysis.heuristics;
  const needsTypeScript = importsEnabled
    || heuristics.propertyLiveness
    || heuristics.parallelKeyedLiterals
    || heuristics.fakeExternalStore
    || heuristics.duplicateConstants;
  const diagnostics: MutableDiagnostic[] = [];

  if (needsTypeScript) {
    let ts: TypeScriptModule | null = null;
    try {
      ts = typeScriptFrom(root);
    } catch (error) {
      const reason = error instanceof TypeScriptUnavailableError
        ? error.message
        : `could not load TypeScript: ${error instanceof Error ? error.message : String(error)}`;
      diagnostics.push({
        category: "advisory",
        actionable: false,
        code: "typescript_unavailable",
        severity: "warning",
        message: reason,
      });
    }
    if (ts) {
      const workspace = new Workspace(root, snapshot, config, ts);
      if (importsEnabled) diagnostics.push(...analyzeImportPaths(workspace, config));
      if (heuristics.propertyLiveness) diagnostics.push(...analyzePropertyLiveness(workspace));
      if (heuristics.parallelKeyedLiterals) {
        diagnostics.push(...analyzeParallelKeyedLiterals(workspace, heuristics.parallelKeyedLiteralMinKeys));
      }
      if (heuristics.fakeExternalStore) diagnostics.push(...analyzeFakeExternalStores(workspace));
      if (heuristics.duplicateConstants) {
        diagnostics.push(...analyzeDuplicateConstants(
          workspace,
          heuristics.duplicateConstantMinLength,
          heuristics.duplicateConstantMinOccurrences,
          heuristics.duplicateConstantIgnore,
        ));
      }
    }
  }
  if (heuristics.shadowedTailwindUtilities) {
    diagnostics.push(...analyzeTailwindUtilityShadow(root, snapshot, config));
  }
  return diagnostics.sort(compareDiagnostics) as DiagnosticLike[];
}


/** True when a project explicitly enabled at least one host-side advisory probe. */
export function advisoryAnalysisEnabled(config: ShrikeConfig): boolean {
  const heuristics = config.analysis.heuristics;
  return config.analysis.imports.enabled
    || heuristics.propertyLiveness
    || heuristics.parallelKeyedLiterals
    || heuristics.fakeExternalStore
    || heuristics.duplicateConstants
    || heuristics.shadowedTailwindUtilities;
}

/** Run enabled advisory probes and never affect deletion, cleanup, or default scan paths. */
export async function collectAdvisories(
  root: string,
  snapshot: Snapshot,
  config: ShrikeConfig,
): Promise<DiagnosticLike[]> {
  if (!advisoryAnalysisEnabled(config)) return [];
  return analyzeAdvisories({ root, snapshot, config });
}
