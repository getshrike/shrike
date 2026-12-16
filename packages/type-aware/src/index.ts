import { createHash } from "node:crypto";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type * as TypeScript from "typescript";

import { lineColToUtf16, utf8ByteOffsetToLineCol, utf8ByteOffsetToUtf16 } from "@shrike/protocol";
import { lazyTypeScript, type TypeScriptModule } from "@shrike/ts-runtime";

/**
 * Optional type-aware confirmation.
 *
 * The checker can confirm or refute a syntactic candidate, but it never creates
 * one. A missing package, a compiler error, a timeout, or a program over the
 * configured cap produces `unknown`, never `confirmed-dead`.
 *
 * Confirmation is semantic: the oracle asks TypeScript for the symbol at a
 * declaration and follows its references. Text matching (`node.text === name`)
 * is deliberately not used because it treats a shadowed local or an unrelated
 * same-named property in another module as a live reference.
 */

/** Code-point comparison. Never use locale collation in analysis output. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export type TypeAwareStatus = "confirmed-dead" | "confirmed-live" | "unknown";

export interface TypeAwareCandidateInput {
  /** Stable symbol key `path#Name`. */
  candidate: string;
  file: string;
  name: string;
  /** UTF-8 byte offset of the declaration, when the host has a span. */
  byteOffset?: number;
}

export interface TypeAwareRecord {
  candidate: string;
  status: TypeAwareStatus;
  reason: string;
}

export interface TypeAwareReport {
  schemaVersion: "1.0";
  graphHash: string;
  tsVersion: string;
  programHash: string;
  candidates: TypeAwareRecord[];
  summary: {
    confirmedDead: number;
    confirmedLive: number;
    unknown: number;
  };
}

export const TYPE_AWARE_VERSION = "2";

export type TypeAwareBackend = "auto" | "language-service" | "lsp";

export interface TypeAwareOptions {
  tsconfig?: string | null;
  timeoutMs?: number;
  maxProgramFiles?: number;
  cacheDir?: string | null;
  /** Force a backend; `auto` uses the native LSP when explicitly configured. */
  backend?: TypeAwareBackend;
  /** Native TypeScript 7 binary used by the `tsc --lsp --stdio` backend. */
  nativeTsc?: string | null;
}

export interface SymbolQuery {
  file: string;
  name: string;
  byteOffset?: number;
}

export interface MemberQuery extends SymbolQuery {}

export interface ReferenceLocation {
  file: string;
  start: number;
  end: number;
  declaration: boolean;
  /** True when every syntactic path to the reference is type-only. */
  typeOnly?: boolean;
}

/** The semantic operations `@shrike/type-aware` needs from a compiler. */
export interface SemanticOracle {
  findExternalReferences(query: SymbolQuery): Promise<ReferenceLocation[]>;
  isMemberStructurallyRequired(query: MemberQuery): Promise<boolean>;
  /** Why a member cannot be removed, or `null` when it is not structurally required. */
  memberRequirement(query: MemberQuery): Promise<"override" | "interface-contract" | null>;
  dispose(): Promise<void>;
}

function programHash(
  graphHash: string,
  root: string,
  tsconfig: string,
  rootNames: string[],
  compilerVersion: string,
): string {
  // The same repository in two checkout directories must produce the same
  // hash: normalize every path relative to the root before hashing.
  const normalize = (path: string): string => relative(root, path).split(sep).join("/");
  const digest = createHash("sha256")
    .update(`${graphHash}\0${TYPE_AWARE_VERSION}\0${compilerVersion}\0`)
    .update(`${normalize(tsconfig)}\0${rootNames.map(normalize).sort().join("\0")}`)
    .digest("hex");
  return `sha256:${digest}`;
}

interface LoadedProgram {
  program: TypeScript.Program;
  tsconfigPath: string;
  rootNames: string[];
  error?: string;
}

function loadProgram(
  root: string,
  snapshotFiles: string[],
  options: TypeAwareOptions,
  ts: TypeScriptModule,
): LoadedProgram {
  const tsconfigPath = resolve(root, options.tsconfig ?? "tsconfig.json");
  let rootNames = snapshotFiles.map((file) => resolve(root, file));
  let compilerOptions: TypeScript.CompilerOptions = {
    strict: true,
    noEmit: true,
    allowJs: true,
    checkJs: false,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
  };
  if (existsSync(tsconfigPath)) {
    const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (read.error) {
      return { program: ts.createProgram([], {}), tsconfigPath, rootNames, error: ts.flattenDiagnosticMessageText(read.error.messageText, " ") };
    }
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root, undefined, tsconfigPath);
    if (parsed.errors.length > 0) {
      return {
        program: ts.createProgram([], {}),
        tsconfigPath,
        rootNames,
        error: parsed.errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, " ")).join("; "),
      };
    }
    compilerOptions = parsed.options;
    rootNames = parsed.fileNames;
  }
  const program = ts.createProgram({ rootNames, options: compilerOptions });
  return { program, tsconfigPath, rootNames, error: undefined };
}

function hasCompilerError(program: TypeScript.Program, ts: TypeScriptModule): boolean {
  const diagnostics = [
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];
  return diagnostics.some((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
}

function isDeclarationFile(file: string): boolean {
  return /\.d\.[cm]?ts$/.test(file);
}

function hasOverride(node: TypeScript.Node, ts: TypeScriptModule): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.OverrideKeyword) ?? false;
}

function isCandidateDeclaration(node: TypeScript.Node, ts: TypeScriptModule): boolean {
  return ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isEnumMember(node) ||
    ts.isModuleDeclaration(node) ||
    ts.isVariableDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isMethodSignature(node) ||
    ts.isPropertySignature(node);
}

function declaredName(node: TypeScript.Node, ts: TypeScriptModule): string | undefined {
  if (!isCandidateDeclaration(node, ts)) return undefined;
  const name = (node as TypeScript.NamedDeclaration).name;
  if (name === undefined) return undefined;
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)
    ? name.text
    : undefined;
}

function declarationNodes(source: TypeScript.SourceFile, name: string, ts: TypeScriptModule): TypeScript.Node[] {
  const nodes: TypeScript.Node[] = [];
  const visit = (node: TypeScript.Node): void => {
    if (declaredName(node, ts) === name) nodes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return nodes;
}

/** Smallest node whose range contains `position`. */
function nodeAtPosition(source: TypeScript.SourceFile, position: number, ts: TypeScriptModule): TypeScript.Node {
  let found: TypeScript.Node = source;
  const visit = (node: TypeScript.Node): void => {
    const start = node.getStart(source);
    const end = node.getEnd();
    if (position < start || position >= end) return;
    found = node;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Find the declaration named `name` that contains `position`. */
function declarationAt(
  source: TypeScript.SourceFile,
  name: string,
  position: number,
  ts: TypeScriptModule,
): TypeScript.Node | undefined {
  for (let node: TypeScript.Node | undefined = nodeAtPosition(source, position, ts); node; node = node.parent) {
    if (declaredName(node, ts) === name) return node;
  }
  return undefined;
}

/** True when no runtime path reaches the identifier at `position`. */
function isTypeOnlyReference(source: TypeScript.SourceFile, position: number, ts: TypeScriptModule): boolean {
  for (let node: TypeScript.Node | undefined = nodeAtPosition(source, position, ts); node; node = node.parent) {
    if (
      ts.isTypeReferenceNode(node) ||
      ts.isTypeQueryNode(node) ||
      ts.isImportTypeNode(node) ||
      ts.isExpressionWithTypeArguments(node)
    ) {
      return true;
    }
    if (ts.isImportDeclaration(node)) return node.importClause?.isTypeOnly === true;
    if (ts.isImportSpecifier(node)) {
      const clause = node.parent?.parent;
      return node.isTypeOnly || (clause !== undefined && ts.isImportClause(clause) && clause.isTypeOnly);
    }
    if (ts.isExportDeclaration(node)) return node.isTypeOnly;
    if (ts.isExportSpecifier(node)) {
      const declaration = node.parent?.parent;
      return node.isTypeOnly ||
        (declaration !== undefined && ts.isExportDeclaration(declaration) && declaration.isTypeOnly);
    }
    if (ts.isSourceFile(node)) break;
  }
  return false;
}

function declarationPosition(source: TypeScript.SourceFile, node: TypeScript.Node): number {
  const name = (node as TypeScript.NamedDeclaration).name;
  return (name ?? node).getStart(source);
}

/**
 * TypeScript 5/6 in-process Language Service backend.
 *
 * One service is created per command and reused for every candidate, so a
 * batch of confirmations does not rebuild the program for each symbol.
 */
export class TsLanguageServiceBackend implements SemanticOracle {
  private readonly service: TypeScript.LanguageService;
  private readonly root: string;
  private readonly ts: TypeScriptModule;
  private readonly sources = new Map<string, TypeScript.SourceFile>();

  constructor(
    root: string,
    rootNames: string[],
    compilerOptions: TypeScript.CompilerOptions,
    ts: TypeScriptModule,
  ) {
    this.root = root;
    this.ts = ts;
    const host: TypeScript.LanguageServiceHost = {
      getScriptFileNames: () => rootNames,
      getScriptVersion: () => "0",
      getScriptSnapshot: (fileName) => {
        if (!existsSync(fileName)) return undefined;
        return ts.ScriptSnapshot.fromString(readFileSync(fileName, "utf8"));
      },
      getCurrentDirectory: () => root,
      getCompilationSettings: () => compilerOptions,
      getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    };
    this.service = ts.createLanguageService(host, ts.createDocumentRegistry());
  }

  private source(file: string): TypeScript.SourceFile | undefined {
    const absolute = resolve(this.root, file);
    const cached = this.sources.get(absolute);
    if (cached) return cached;
    const program = this.service.getProgram();
    const source = program?.getSourceFile(absolute);
    if (source) this.sources.set(absolute, source);
    return source;
  }

  private declarations(query: SymbolQuery): { source: TypeScript.SourceFile; nodes: TypeScript.Node[] } | undefined {
    const source = this.source(query.file);
    if (!source) return undefined;
    const nodes = query.byteOffset === undefined
      ? declarationNodes(source, query.name, this.ts)
      : [declarationAt(source, query.name, utf8ByteOffsetToUtf16(source.text, query.byteOffset), this.ts)];
    const resolved = nodes.filter((node): node is TypeScript.Node => node !== undefined);
    if (resolved.length === 0) return undefined;
    return { source, nodes: resolved };
  }

  async findExternalReferences(query: SymbolQuery): Promise<ReferenceLocation[]> {
    const found = this.declarations(query);
    if (!found) throw new Error(`declaration-not-found: ${query.file}#${query.name}`);
    const { source, nodes } = found;
    const definitionStarts = new Set(
      nodes.map((node) => `${source.fileName}:${declarationPosition(source, node)}`),
    );
    const references: ReferenceLocation[] = [];
    const seen = new Set<string>();
    for (const node of nodes) {
      const entries = this.service.findReferences(source.fileName, declarationPosition(source, node)) ?? [];
      for (const symbol of entries) {
        for (const entry of symbol.references) {
          const key = `${entry.fileName}:${entry.textSpan.start}:${entry.textSpan.length}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const declaration = entry.isDefinition === true ||
            definitionStarts.has(`${entry.fileName}:${entry.textSpan.start}`);
          const entrySource = this.service.getProgram()?.getSourceFile(entry.fileName);
          references.push({
            file: relative(this.root, entry.fileName).split(sep).join("/"),
            start: entry.textSpan.start,
            end: entry.textSpan.start + entry.textSpan.length,
            declaration,
            typeOnly: entrySource ? isTypeOnlyReference(entrySource, entry.textSpan.start, this.ts) : false,
          });
        }
      }
    }
    references.sort((left, right) =>
      compareText(left.file, right.file) || left.start - right.start || left.end - right.end);
    return references;
  }

  async isMemberStructurallyRequired(query: MemberQuery): Promise<boolean> {
    return (await this.memberRequirement(query)) !== null;
  }

  async memberRequirement(query: MemberQuery): Promise<"override" | "interface-contract" | null> {
    const found = this.declarations(query);
    if (!found) throw new Error(`declaration-not-found: ${query.file}#${query.name}`);
    const { source, nodes } = found;
    for (const node of nodes) {
      if (hasOverride(node, this.ts)) return "override";
      // `getImplementationAtPosition` answers for an interface member ("who
      // implements this?"), but for a class member it returns the member
      // itself, which would mark every method as live. Only interface
      // contracts are meaningful here; class-to-interface references are
      // already reported by `findReferences`.
      if (!this.ts.isMethodSignature(node) && !this.ts.isPropertySignature(node)) continue;
      const implementations = this.service.getImplementationAtPosition(
        source.fileName,
        declarationPosition(source, node),
      ) ?? [];
      if (implementations.length > 0) return "interface-contract";
    }
    return null;
  }

  async dispose(): Promise<void> {
    this.service.dispose();
    this.sources.clear();
  }
}

interface JsonRpcResponse {
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

interface LspPosition {
  line: number;
  character: number;
}

interface LspLocation {
  uri: string;
  range: { start: LspPosition; end: LspPosition };
}

/**
 * TypeScript 7 / `tsgo` backend over `tsc --lsp --stdio`.
 *
 * The native compiler does not expose the synchronous Language Service API, so
 * Shrike speaks LSP. Requests are serialized with a monotonically increasing
 * id and every response is bounded by the command timeout.
 */
export class TsNativeLspBackend implements SemanticOracle {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  private buffer = Buffer.alloc(0);
  private readonly root: string;
  private readonly binary: string;
  private readonly timeoutMs: number;
  private initialized = false;
  private unreadable = false;

  constructor(root: string, binary: string, timeoutMs: number) {
    this.root = root;
    this.binary = binary;
    this.timeoutMs = timeoutMs;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.child = spawn(this.binary, ["--lsp", "--stdio"], {
      cwd: this.root,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.consume(chunk));
    this.child.on("exit", (code) => {
      this.unreadable = true;
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`native TypeScript LSP exited with code ${code ?? "null"}`));
        this.pending.delete(id);
      }
    });
    const rootUri = pathToFileURL(this.root).href;
    await this.request("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: {},
    });
    this.notify("initialized", {});
    this.initialized = true;
  }

  private consume(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const lengthMatch = /Content-Length:\s*(\d+)/i.exec(header);
      if (!lengthMatch?.[1]) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number.parseInt(lengthMatch[1], 10);
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + length) return;
      const body = this.buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
      this.buffer = this.buffer.subarray(bodyStart + length);
      let message: JsonRpcResponse;
      try {
        message = JSON.parse(body) as JsonRpcResponse;
      } catch {
        continue;
      }
      if (typeof message.id !== "number") continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    }
  }

  private frame(payload: Record<string, unknown>): void {
    const child = this.child;
    if (!child || this.unreadable) throw new Error("native TypeScript LSP is not running");
    const body = JSON.stringify({ jsonrpc: "2.0", ...payload });
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.frame({ method, params });
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolvePromise, reject) => {
      const id = this.nextId;
      this.nextId += 1;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`native TypeScript LSP timed out on ${method}`));
      }, this.timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
      try {
        this.frame({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private uriFor(file: string): string {
    return pathToFileURL(resolve(this.root, file)).href;
  }

  private async locations(method: string, query: SymbolQuery): Promise<LspLocation[]> {
    await this.initialize();
    // Without a declaration offset the LSP cannot anchor a semantic query;
    // returning an empty list would be indistinguishable from "no references".
    if (query.byteOffset === undefined) {
      throw new Error(`declaration-offset-required: ${query.file}#${query.name}`);
    }
    const source = readFileSync(resolve(this.root, query.file), "utf8");
    const position = utf8ByteOffsetToLineCol(source, query.byteOffset);
    const result = await this.request(method, {
      textDocument: { uri: this.uriFor(query.file) },
      position,
      context: { includeDeclaration: true },
    });
    if (Array.isArray(result)) return result as LspLocation[];
    return [];
  }

  async findExternalReferences(query: SymbolQuery): Promise<ReferenceLocation[]> {
    const locations = await this.locations("textDocument/references", query);
    const references: ReferenceLocation[] = [];
    for (const location of locations) {
      let file: string;
      try {
        file = relative(this.root, fileURLToPath(location.uri)).split(sep).join("/");
      } catch {
        continue;
      }
      if (file.startsWith("..") || file.includes("node_modules/")) continue;
      const source = readFileSync(resolve(this.root, file), "utf8");
      const start = lineColToUtf16(source, location.range.start.line, location.range.start.character);
      const end = lineColToUtf16(source, location.range.end.line, location.range.end.character);
      const declaration = file === query.file && start === this.declarationOffset(query);
      references.push({ file, start, end, declaration });
    }
    references.sort((left, right) =>
      compareText(left.file, right.file) || left.start - right.start || left.end - right.end);
    return references;
  }

  private declarationOffset(query: SymbolQuery): number | undefined {
    if (query.byteOffset === undefined) return undefined;
    const source = readFileSync(resolve(this.root, query.file), "utf8");
    return utf8ByteOffsetToUtf16(source, query.byteOffset);
  }

  async isMemberStructurallyRequired(_query: MemberQuery): Promise<boolean> {
    // `textDocument/implementation` from a class member returns the member
    // itself, which would make every method look live. Explicit interface and
    // override references already appear in `textDocument/references`.
    return false;
  }

  async memberRequirement(_query: MemberQuery): Promise<"override" | "interface-contract" | null> {
    return null;
  }

  async dispose(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      if (this.initialized && !this.unreadable) await this.request("shutdown", {});
      this.notify("exit", {});
    } catch {
      // The process may have exited already.
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("native TypeScript LSP disposed"));
    }
    this.pending.clear();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }, 1_000);
      timer.unref();
    }
  }
}

function detectNativeTsc(options: TypeAwareOptions): string | null {
  if (options.backend === "language-service") return null;
  const configured = options.nativeTsc ?? process.env.SHRIKE_TSC ?? null;
  if (options.backend === "lsp") return configured ?? "tsc";
  return configured;
}

function versionOf(tsc: string): string {
  try {
    const result = spawnSync(tsc, ["--version"], { encoding: "utf8", timeout: 10_000 });
    const version = result.stdout.trim().split(/\s+/).at(-1);
    return version && /^\d+\.\d+/.test(version) ? version : "unknown";
  } catch {
    return "unknown";
  }
}

/** Narrow a cached JSON value before trusting it as a type-aware report. */
function isTypeAwareReport(value: unknown): value is TypeAwareReport {
  if (typeof value !== "object" || value === null) return false;
  const report = value as Partial<TypeAwareReport>;
  return report.schemaVersion === "1.0" &&
    typeof report.graphHash === "string" &&
    typeof report.programHash === "string" &&
    Array.isArray(report.candidates) &&
    report.candidates.every((candidate) =>
      typeof candidate?.candidate === "string" &&
      ["confirmed-dead", "confirmed-live", "unknown"].includes(candidate.status) &&
      typeof candidate.reason === "string") &&
    typeof report.summary?.confirmedDead === "number" &&
    typeof report.summary?.confirmedLive === "number" &&
    typeof report.summary?.unknown === "number";
}

function emptyReport(
  graphHash: string,
  tsVersion: string,
  hash: string,
  candidates: TypeAwareCandidateInput[],
  reason: string,
): TypeAwareReport {
  return {
    schemaVersion: "1.0",
    graphHash,
    tsVersion,
    programHash: hash,
    candidates: candidates
      .map((candidate) => ({ candidate: candidate.candidate, status: "unknown" as const, reason }))
      .sort((left, right) => compareText(left.candidate, right.candidate)),
    summary: {
      confirmedDead: 0,
      confirmedLive: 0,
      unknown: candidates.length,
    },
  };
}

/**
 * Confirm or refute candidates with the TypeScript checker. Pure per input.
 *
 * The compiler is loaded lazily from `root`, so module evaluation never loads
 * TypeScript and concurrent analyses resolve their own project's compiler.
 */
export async function analyzeTypeAware(
  root: string,
  snapshot: { graphHash: string; files: Array<{ path: string }> },
  candidates: TypeAwareCandidateInput[],
  options: TypeAwareOptions = {},
): Promise<TypeAwareReport> {
  const ts = lazyTypeScript(() => root);
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxProgramFiles = options.maxProgramFiles ?? 5_000;
  const nativeTsc = detectNativeTsc(options);
  const native = nativeTsc !== null;
  const loaded = native ? null : loadProgram(root, snapshot.files.map((file) => file.path), options, ts);
  const tsconfigPath = loaded?.tsconfigPath ?? resolve(root, options.tsconfig ?? "tsconfig.json");
  const rootNames = loaded?.rootNames ?? snapshot.files.map((file) => resolve(root, file.path));
  const tsVersion = native ? versionOf(nativeTsc) : ts.version;
  const hash = programHash(snapshot.graphHash, root, tsconfigPath, rootNames, tsVersion);
  if (loaded?.error) return emptyReport(snapshot.graphHash, tsVersion, hash, candidates, `compiler-error: ${loaded.error}`);
  if (rootNames.length > maxProgramFiles) {
    return emptyReport(snapshot.graphHash, tsVersion, hash, candidates, `program-too-large: ${rootNames.length} files exceeds ${maxProgramFiles}`);
  }
  if (Date.now() - started > timeoutMs) return emptyReport(snapshot.graphHash, tsVersion, hash, candidates, "timeout");
  if (loaded?.program && hasCompilerError(loaded.program, ts)) {
    return emptyReport(snapshot.graphHash, tsVersion, hash, candidates, "compiler-error");
  }

  const cachePath = options.cacheDir
    ? join(root, options.cacheDir, "type-aware", `${hash.replace(/^sha256:/, "")}.json`)
    : null;
  if (cachePath && existsSync(cachePath)) {
    try {
      const cached: unknown = JSON.parse(readFileSync(cachePath, "utf8"));
      if (isTypeAwareReport(cached) && cached.programHash === hash) return cached;
    } catch {
      // A corrupt cache is ignored and rebuilt.
    }
  }

  let oracle: SemanticOracle;
  try {
    oracle = native
      ? new TsNativeLspBackend(root, nativeTsc, Math.min(timeoutMs, 15_000))
      : new TsLanguageServiceBackend(root, rootNames, loaded?.program?.getCompilerOptions() ?? {}, ts);
    if (oracle instanceof TsNativeLspBackend) await oracle.initialize();
  } catch (error) {
    return emptyReport(
      snapshot.graphHash,
      tsVersion,
      hash,
      candidates,
      `oracle-error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const records: TypeAwareRecord[] = [];
  try {
    for (const candidate of candidates) {
      if (!candidate.name || candidate.name === "__module__") {
        records.push({ candidate: candidate.candidate, status: "unknown", reason: "module record" });
        continue;
      }
      if (isDeclarationFile(candidate.file)) {
        records.push({ candidate: candidate.candidate, status: "confirmed-live", reason: "declaration file" });
        continue;
      }
      const query: SymbolQuery = {
        file: candidate.file,
        name: candidate.name,
        ...(candidate.byteOffset === undefined ? {} : { byteOffset: candidate.byteOffset }),
      };
      try {
        const references = await oracle.findExternalReferences(query);
        const external = references.filter((reference) => !reference.declaration);
        if (external.length > 0) {
          const typeOnly = external.every((reference) => reference.typeOnly === true);
          records.push({
            candidate: candidate.candidate,
            status: "confirmed-live",
            reason: typeOnly ? "type-only reference" : "reference in the program",
          });
          continue;
        }
        const requirement = await oracle.memberRequirement(query);
        if (requirement !== null) {
          records.push({
            candidate: candidate.candidate,
            status: "confirmed-live",
            reason: requirement === "override" ? "override" : "interface contract",
          });
          continue;
        }
        records.push({ candidate: candidate.candidate, status: "confirmed-dead", reason: "no type reference" });
      } catch (error) {
        records.push({
          candidate: candidate.candidate,
          status: "unknown",
          reason: `oracle-error: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  } finally {
    await oracle.dispose();
  }

  records.sort((left, right) => compareText(left.candidate, right.candidate));
  const report: TypeAwareReport = {
    schemaVersion: "1.0",
    graphHash: snapshot.graphHash,
    tsVersion,
    programHash: hash,
    candidates: records,
    summary: {
      confirmedDead: records.filter((record) => record.status === "confirmed-dead").length,
      confirmedLive: records.filter((record) => record.status === "confirmed-live").length,
      unknown: records.filter((record) => record.status === "unknown").length,
    },
  };
  if (cachePath) {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  return report;
}
