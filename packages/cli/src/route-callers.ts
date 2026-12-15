/**
 * Orphan route/entry caller analysis (opt-in `--with routes`).
 *
 * Framework route files are entries, so reachability alone never makes them
 * dead. This pass builds a small route table from graph entries, collects
 * static route URL references from the TypeScript AST, attributes each
 * reference to the enclosing symbol's liveness, and reports a route only when
 * it has explicit in-repo references and every one of them is dead. Routes
 * with no in-repo references stay protected because external clients can call
 * them. Dynamic URL expressions fail closed for the routes they can target.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import type * as TypeScript from "typescript";
import { TypeScriptUnavailableError, typeScriptFrom, type TypeScriptModule } from "@shrike/ts-runtime";

import type { Snapshot } from "./cli-types.ts";

export interface OrphanRouteRecord {
  file: string;
  route: string;
  methods: string[];
  deadReferrers: string[];
  detail: string;
}

export interface RouteCallerAnalysis {
  orphans: OrphanRouteRecord[];
  diagnostics: string[];
}

interface RouteDescriptor {
  file: string;
  route: string;
  dynamic: boolean;
  api: boolean;
  methods: string[];
  pattern: RegExp;
}

interface Reference {
  file: string;
  status: "live" | "dead";
  url: string;
}

interface DynamicAccess {
  file: string;
  scope: string | null;
}

const HTTP_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".vue",
  ".svelte",
  ".astro",
];

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function read(root: string, path: string): string {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return "";
  }
}

function stripExtension(path: string): string {
  return path.replace(/\.(?:tsx?|jsx?|mjs|cjs|mts|cts|mdx)$/i, "");
}

function appRootRelative(path: string): string | null {
  const pattern = /(?:^|\/)(?:src\/)?app\//g;
  let match: RegExpExecArray | null;
  let last: RegExpExecArray | null = null;
  while ((match = pattern.exec(path)) !== null) last = match;
  if (last === null) return null;
  return path.slice(last.index + last[0].length);
}

function pagesRootRelative(path: string): string | null {
  const pattern = /(?:^|\/)(?:src\/)?pages\//g;
  let match: RegExpExecArray | null;
  let last: RegExpExecArray | null = null;
  while ((match = pattern.exec(path)) !== null) last = match;
  if (last === null) return null;
  return path.slice(last.index + last[0].length);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface RoutePattern {
  route: string;
  dynamic: boolean;
  pattern: RegExp;
}

function routePatternFromSegments(segments: readonly string[]): RoutePattern {
  let dynamic = false;
  const display: string[] = [];
  const regex: string[] = [];
  for (const segment of segments) {
    if (segment.length === 0) continue;
    if (/^\(.+\)$/.test(segment) || segment.startsWith("@")) continue;
    display.push(segment);
    if (/^\[\[\.\.\.[^\]]+\]\]$/.test(segment)) {
      dynamic = true;
      regex.push("(?:/.*)?");
    } else if (/^\[\.\.\.[^\]]+\]$/.test(segment)) {
      dynamic = true;
      regex.push("/.+");
    } else if (/^\[[^\]]+\]$/.test(segment)) {
      dynamic = true;
      regex.push("/[^/]+");
    } else {
      regex.push(`/${escapeRegex(segment)}`);
    }
  }
  const route = display.length === 0 ? "/" : `/${display.join("/")}`;
  const body = regex.length === 0 ? "/" : regex.join("");
  return {
    route,
    dynamic,
    pattern: new RegExp(`^${body}$`),
  };
}

function routePatternForApp(relative: string): RoutePattern | null {
  const withoutExtension = stripExtension(relative);
  const segments = withoutExtension.split("/");
  const stem = segments.pop() ?? "";
  if (stem !== "route" && stem !== "page") return null;
  return routePatternFromSegments(segments);
}

function routePatternForPages(relative: string): RoutePattern | null {
  const withoutExtension = stripExtension(relative);
  const segments = withoutExtension.split("/");
  let stem = segments.pop() ?? "";
  if (["_app", "_document", "_error"].includes(stem)) return null;
  if (stem === "index") {
    stem = "";
  } else {
    segments.push(stem);
  }
  return routePatternFromSegments(segments);
}

function buildRouteTable(snapshot: Snapshot): RouteDescriptor[] {
  const entryFiles = new Map<string, string>();
  for (const entry of snapshot.entries) {
    if (!entry.framework.startsWith("next-")) continue;
    if (entry.route === null) continue;
    const file = entry.symbol.split("#", 1)[0] ?? "";
    if (file.length === 0) continue;
    entryFiles.set(file, entry.framework);
  }
  const routes: RouteDescriptor[] = [];
  for (const [file, framework] of [...entryFiles.entries()].sort(([left], [right]) =>
    compareText(left, right))) {
    const isApp = framework === "next-app" || appRootRelative(file) !== null;
    let pattern: RoutePattern | null = null;
    let api = false;
    if (isApp) {
      const relative = appRootRelative(file);
      if (relative !== null) {
        const stem = stripExtension(relative).split("/").pop() ?? "";
        pattern = routePatternForApp(relative);
        api = stem === "route";
      }
    }
    if (pattern === null) {
      const relative = pagesRootRelative(file);
      if (relative !== null) {
        pattern = routePatternForPages(relative);
        api = relative === "api" || relative.startsWith("api/");
      }
    }
    if (pattern === null) continue;
    const methods: string[] = [];
    if (api) {
      for (const symbol of snapshot.symbols) {
        if (symbol.file !== file) continue;
        if (HTTP_METHODS.has(symbol.name) && symbol.exported) methods.push(symbol.name);
      }
      methods.sort(compareText);
    }
    routes.push({
      file,
      route: pattern.route,
      dynamic: pattern.dynamic,
      api,
      methods: [...new Set(methods)],
      pattern: pattern.pattern,
    });
  }
  return routes;
}

function scriptText(path: string, text: string): string {
  const lower = path.toLowerCase();
  if (!/\.(?:vue|svelte|astro)$/.test(lower)) return text;
  if (lower.endsWith(".astro")) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (match?.[1] !== undefined) return match[1];
  }
  return [...text.matchAll(/<script(?=[\s/>])[^>]*>([\s\S]*?)<\/script(?=[\s/>])[^>]*>/gi)]
    .map((match) => match[1] ?? "")
    .join("\n");
}

function scriptKind(ts: TypeScriptModule, path: string): TypeScript.ScriptKind {
  const lower = path.toLowerCase();
  if (lower.endsWith(".tsx") || lower.endsWith(".jsx") || /\.(?:vue|svelte|astro)$/.test(lower)) {
    return ts.ScriptKind.TSX;
  }
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function isStringNode(
  ts: TypeScriptModule,
  node: TypeScript.Node | undefined,
): node is TypeScript.StringLiteral | TypeScript.NoSubstitutionTemplateLiteral {
  return node !== undefined
    && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));
}

function staticExpressionText(ts: TypeScriptModule, node: TypeScript.Expression): string | null {
  if (isStringNode(ts, node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return staticExpressionText(ts, node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticExpressionText(ts, node.left);
    const right = staticExpressionText(ts, node.right);
    return left !== null && right !== null ? left + right : null;
  }
  return null;
}

function dynamicPrefix(ts: TypeScriptModule, node: TypeScript.Expression, depth = 0): string | null {
  if (depth > 20) return null;
  if (ts.isParenthesizedExpression(node)) return dynamicPrefix(ts, node.expression, depth + 1);
  if (ts.isTemplateExpression(node)) return node.head.text;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticExpressionText(ts, node.left);
    if (left !== null) return left;
    return dynamicPrefix(ts, node.left, depth + 1);
  }
  if (ts.isConditionalExpression(node)) {
    return dynamicPrefix(ts, node.whenTrue, depth + 1)
      ?? dynamicPrefix(ts, node.whenFalse, depth + 1);
  }
  return null;
}

function normalizeRouteUrl(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("//")
    || lower.startsWith("data:") || lower.startsWith("blob:") || lower.startsWith("javascript:")
    || lower.startsWith("mailto:") || lower.startsWith("#") || trimmed.startsWith(".")
  ) {
    return null;
  }
  const withoutSuffix = trimmed.split(/[?#]/, 1)[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutSuffix);
  } catch {
    return null;
  }
  if (!decoded.startsWith("/")) return null;
  let normalized = posix.normalize(decoded);
  if (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.replace(/\/+$/, "");
  return normalized.length === 0 ? "/" : normalized;
}

function routePrefix(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed.split(/[?#]/, 1)[0] ?? "");
  } catch {
    return null;
  }
  if (!decoded.startsWith("/")) return null;
  if (decoded.startsWith("//")) return null;
  const normalized = posix.normalize(decoded);
  return normalized.length === 0 ? "/" : normalized;
}

function basePathOf(root: string): string | null {
  for (const name of ["next.config.ts", "next.config.js", "next.config.mjs", "next.config.cjs"]) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    const text = read(root, name);
    const match = /\bbasePath\s*:\s*["']([^"']+)["']/.exec(text);
    if (match?.[1]?.startsWith("/")) {
      const normalized = posix.normalize(match[1]).replace(/\/+$/, "");
      if (normalized.length > 1) return normalized;
    }
  }
  return null;
}

function stripBasePath(url: string, basePath: string | null): string {
  if (basePath === null || url === basePath) return url === basePath ? "/" : url;
  if (url.startsWith(`${basePath}/`)) return url.slice(basePath.length);
  return url;
}

function calleeName(ts: TypeScriptModule, node: TypeScript.Expression): string | null {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) return node.name.text;
  return null;
}

function isRouteCallName(name: string): boolean {
  return /(?:fetch|request|redirect|navigate|push|replace|prefetch)$/i.test(name)
    || name === "ky";
}

function propertyNameText(ts: TypeScriptModule, name: TypeScript.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return null;
}

const ROUTE_ATTRIBUTES = new Set(["href", "action", "to"]);
const ROUTE_PROPERTIES = new Set(["href", "action", "to"]);

function collectReferences(
  root: string,
  snapshot: Snapshot,
  ts: TypeScriptModule,
): { references: Reference[]; dynamic: DynamicAccess[] } {
  const references: Reference[] = [];
  const dynamic: DynamicAccess[] = [];
  const provided = snapshot.live !== undefined
    || snapshot.candidates !== undefined
    || snapshot.unusedFiles !== undefined;
  const live = new Set(snapshot.live ?? []);
  const candidates = new Set(snapshot.candidates ?? []);
  const unusedFiles = new Set(snapshot.unusedFiles ?? []);
  const symbolsByFile = new Map<string, { key: string; start: number; end: number }[]>();
  for (const symbol of snapshot.symbols) {
    if (symbol.key.endsWith("#__module__")) continue;
    if (!symbol.span || typeof symbol.span.start !== "number" || typeof symbol.span.end !== "number") {
      continue;
    }
    const list = symbolsByFile.get(symbol.file) ?? [];
    list.push({ key: symbol.key, start: symbol.span.start, end: symbol.span.end });
    symbolsByFile.set(symbol.file, list);
  }
  for (const list of symbolsByFile.values()) {
    list.sort((left, right) =>
      left.start - right.start || left.end - right.end || compareText(left.key, right.key));
  }

  const statusOf = (file: string, offset: number | undefined): "live" | "dead" => {
    if (!provided) return "live";
    if (offset !== undefined) {
      let matched: { key: string; start: number; end: number } | undefined;
      for (const symbol of symbolsByFile.get(file) ?? []) {
        if (offset < symbol.start || offset > symbol.end) continue;
        if (matched === undefined || symbol.end - symbol.start <= matched.end - matched.start) {
          matched = symbol;
        }
      }
      if (matched !== undefined) {
        if (live.has(matched.key)) return "live";
        if (candidates.has(matched.key)) return "dead";
      }
    }
    if (unusedFiles.has(file)) return "dead";
    const moduleKey = `${file}#__module__`;
    if (candidates.has(moduleKey) && !live.has(moduleKey)) return "dead";
    const symbols = symbolsByFile.get(file) ?? [];
    if (symbols.length > 0) {
      const anyLive = symbols.some((symbol) => live.has(symbol.key));
      const allCandidates = symbols.every((symbol) => candidates.has(symbol.key));
      if (!anyLive && allCandidates) return "dead";
    }
    return "live";
  };

  const basePath = basePathOf(root);
  const isReferenceSource = (path: string): boolean =>
    SOURCE_EXTENSIONS.some((suffix) => path.toLowerCase().endsWith(suffix));

  for (const file of snapshot.files) {
    const path = file.path;
    if (!isReferenceSource(path)) continue;
    const raw = read(root, path);
    if (raw.length === 0) continue;
    const text = scriptText(path, raw);
    const nonAscii = Buffer.byteLength(text, "utf8") !== text.length;
    const sourceFile = ts.createSourceFile(
      path,
      text,
      ts.ScriptTarget.Latest,
      true,
      scriptKind(ts, path),
    );
    const byteOffsetOf = (node: TypeScript.Node): number => {
      const start = node.getStart(sourceFile);
      return nonAscii ? Buffer.byteLength(text.slice(0, Math.max(0, start)), "utf8") : start;
    };

    const recordStatic = (node: TypeScript.Node, value: string): void => {
      const url = normalizeRouteUrl(value);
      if (url === null) return;
      references.push({ file: path, status: statusOf(path, byteOffsetOf(node)), url });
    };
    const recordDynamic = (node: TypeScript.Node, prefix: string | null): void => {
      if (statusOf(path, byteOffsetOf(node)) === "dead") return;
      if (prefix === null) {
        dynamic.push({ file: path, scope: null });
        return;
      }
      const scope = routePrefix(prefix);
      if (scope === null) return;
      dynamic.push({ file: path, scope: stripBasePath(scope, basePath) });
    };
    const recordExpression = (node: TypeScript.Node, expression: TypeScript.Expression): void => {
      const staticText = staticExpressionText(ts, expression);
      if (staticText !== null) {
        recordStatic(node, staticText);
        return;
      }
      recordDynamic(node, dynamicPrefix(ts, expression));
    };

    const visit = (node: TypeScript.Node): void => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(ts, node.expression);
        if (name !== null && isRouteCallName(name)) {
          const argument = node.arguments[0];
          if (argument !== undefined) recordExpression(node, argument);
        }
      }
      if (ts.isJsxAttribute(node) && node.initializer) {
        const name = ts.isIdentifier(node.name) ? node.name.text : node.name.getText();
        if (ROUTE_ATTRIBUTES.has(name.toLowerCase())) {
          if (isStringNode(ts, node.initializer)) {
            recordStatic(node, node.initializer.text);
          } else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
            recordExpression(node, node.initializer.expression);
          }
        }
      }
      if (ts.isPropertyAssignment(node) && ROUTE_PROPERTIES.has(propertyNameText(ts, node.name) ?? "")) {
        recordExpression(node, node.initializer);
      }
      if (ts.isTemplateExpression(node)) {
        const head = node.head.text;
        if (head.startsWith("/")) recordDynamic(node, head);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  // Normalize basePath once for matching.
  const normalized = references
    .map((reference) => {
      const url = stripBasePath(reference.url, basePath);
      return { ...reference, url };
    });
  return { references: normalized, dynamic };
}

/** Analyze route callers and classify routes whose only callers are dead. */
export async function analyzeRouteCallers(
  root: string,
  snapshot: Snapshot,
): Promise<RouteCallerAnalysis> {
  let ts: TypeScriptModule;
  try {
    ts = typeScriptFrom(root);
  } catch (error) {
    if (error instanceof TypeScriptUnavailableError) {
      return {
        orphans: [],
        diagnostics: [
          `route-callers-unavailable: ${error.message}`,
        ],
      };
    }
    throw error;
  }
  const routes = buildRouteTable(snapshot);
  if (routes.length === 0) return { orphans: [], diagnostics: [] };
  const { references, dynamic } = collectReferences(root, snapshot, ts);

  const blockersByKey = new Map<string, { file: string; scope: string | null; reason: string }>();
  for (const access of dynamic) {
    const reason = access.scope === null || access.scope === "/"
      ? "a dynamic URL expression can reference any route; static route references are incomplete"
      : `a dynamic URL expression can reference routes under ${access.scope}; static route references are incomplete`;
    const key = `${access.file}\u0000${reason}`;
    if (!blockersByKey.has(key)) {
      blockersByKey.set(key, { file: access.file, scope: access.scope, reason });
    }
  }
  const blockers = [...blockersByKey.values()].sort((left, right) =>
    compareText(left.file, right.file) || compareText(left.reason, right.reason));

  const diagnostics = new Set<string>(
    blockers.map((blocker) => `route-callers-incomplete: ${blocker.file}: ${blocker.reason}`),
  );
  const orphans: OrphanRouteRecord[] = [];
  for (const route of routes) {
    const refs = references.filter((reference) =>
      route.dynamic ? route.pattern.test(reference.url) : route.route === reference.url);
    const liveRefs = refs.filter((reference) => reference.status === "live");
    if (liveRefs.length > 0) continue;
    const deadRefs = refs.filter((reference) => reference.status === "dead");
    if (deadRefs.length === 0) continue;
    const affects = blockers.some((blocker) => {
      if (blocker.scope === null || blocker.scope === "/") return true;
      const scope = blocker.scope.endsWith("/") ? blocker.scope : `${blocker.scope}/`;
      return route.route === blocker.scope
        || route.route.startsWith(scope)
        || route.route.startsWith(blocker.scope)
        || (route.dynamic && route.route.startsWith(scope));
    });
    if (affects) continue;
    if (route.dynamic) {
      diagnostics.add(
        `route-callers-incomplete: ${route.file}: dynamic route pattern ${route.route} cannot be proven orphan from static references`,
      );
      continue;
    }
    const deadReferrers = [
      ...new Set(deadRefs.map((reference) => reference.file)),
    ].sort(compareText);
    orphans.push({
      file: route.file,
      route: route.route,
      methods: route.methods,
      deadReferrers,
      detail: `referenced only from dead code: ${deadReferrers.join(", ")}`,
    });
  }
  orphans.sort((left, right) =>
    compareText(left.route, right.route) || compareText(left.file, right.file));
  return { orphans, diagnostics: [...diagnostics].sort(compareText) };
}

export const routeHelpers = {
  normalizeRouteUrl,
  routePatternFromSegments,
  stripExtension,
};
