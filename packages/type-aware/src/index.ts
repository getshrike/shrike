import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import * as ts from "typescript";

/**
 * Optional type-aware confirmation.
 *
 * The checker can confirm or refute a syntactic candidate, but it never creates
 * one. A missing package, a compiler error, a timeout, or a program over the
 * configured cap produces `unknown`, never `confirmed-dead`.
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

export const TYPE_AWARE_VERSION = "1";

export interface TypeAwareOptions {
  tsconfig?: string | null;
  timeoutMs?: number;
  maxProgramFiles?: number;
  cacheDir?: string | null;
}

function programHash(
  graphHash: string,
  root: string,
  tsconfig: string,
  rootNames: string[],
): string {
  // The same repository in two checkout directories must produce the same
  // hash: normalize every path relative to the root before hashing.
  const normalize = (path: string): string => relative(root, path).split(sep).join("/");
  const digest = createHash("sha256")
    .update(`${graphHash}\0${TYPE_AWARE_VERSION}\0${ts.version}\0`)
    .update(`${normalize(tsconfig)}\0${rootNames.map(normalize).sort().join("\0")}`)
    .digest("hex");
  return `sha256:${digest}`;
}

function loadProgram(
  root: string,
  snapshotFiles: string[],
  options: TypeAwareOptions,
): { program: ts.Program; tsconfigPath: string; rootNames: string[]; error?: string } {
  const tsconfigPath = resolve(root, options.tsconfig ?? "tsconfig.json");
  let rootNames = snapshotFiles.map((file) => resolve(root, file));
  let compilerOptions: ts.CompilerOptions = {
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
  return { program, tsconfigPath, rootNames };
}

function hasCompilerError(program: ts.Program): boolean {
  const diagnostics = [
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];
  return diagnostics.some((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
}

function isDeclarationFile(file: string): boolean {
  return file.endsWith(".d.ts");
}

function declarationNode(node: ts.Node): boolean {
  return ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isEnumDeclaration(node) ||
    ts.isVariableDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node);
}

function hasOverride(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.OverrideKeyword) ?? false;
}

function interfaceMembers(program: ts.Program, name: string, file: string): boolean {
  for (const source of program.getSourceFiles()) {
    if (source.isDeclarationFile && source.fileName !== file) continue;
    const visit = (node: ts.Node): boolean => {
      if (ts.isInterfaceDeclaration(node)) {
        for (const member of node.members) {
          if (member.name && ts.isIdentifier(member.name) && member.name.text === name) return true;
        }
      }
      if (ts.isClassDeclaration(node) && node.heritageClauses) {
        for (const clause of node.heritageClauses) {
          for (const type of clause.types) {
            const symbol = type.expression.getText(source);
            if (symbol === name) return true;
          }
        }
      }
      return ts.forEachChild(node, visit) ?? false;
    };
    if (visit(source)) return true;
  }
  return false;
}

function referenced(
  program: ts.Program,
  file: string,
  name: string,
): { live: boolean; typeOnly: boolean; override: boolean; interfaceMember: boolean } {
  let live = false;
  let typeOnly = false;
  let override = false;
  for (const source of program.getSourceFiles()) {
    if (source.isDeclarationFile && source.fileName !== file) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === name) {
        const parent = node.parent;
        const isDeclarationName =
          (ts.isFunctionDeclaration(parent) && parent.name === node) ||
          (ts.isClassDeclaration(parent) && parent.name === node) ||
          (ts.isInterfaceDeclaration(parent) && parent.name === node) ||
          (ts.isTypeAliasDeclaration(parent) && parent.name === node) ||
          (ts.isEnumDeclaration(parent) && parent.name === node) ||
          (ts.isVariableDeclaration(parent) && parent.name === node) ||
          (ts.isMethodDeclaration(parent) && parent.name === node) ||
          (ts.isPropertyDeclaration(parent) && parent.name === node) ||
          (ts.isGetAccessorDeclaration(parent) && parent.name === node) ||
          (ts.isSetAccessorDeclaration(parent) && parent.name === node);
        if (isDeclarationName) {
          if (hasOverride(parent)) override = true;
        } else if (parent && (ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent) || ts.isImportTypeNode(parent))) {
          live = true;
          typeOnly = true;
        } else {
          live = true;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return {
    live,
    typeOnly,
    override,
    interfaceMember: interfaceMembers(program, name, file),
  };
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

/** Confirm or refute candidates with the TypeScript checker. Pure per input. */
export function analyzeTypeAware(
  root: string,
  snapshot: { graphHash: string; files: Array<{ path: string }> },
  candidates: TypeAwareCandidateInput[],
  options: TypeAwareOptions = {},
): TypeAwareReport {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxProgramFiles = options.maxProgramFiles ?? 5_000;
  const loaded = loadProgram(root, snapshot.files.map((file) => file.path), options);
  const { program, tsconfigPath, rootNames, error } = loaded;
  const hash = programHash(snapshot.graphHash, root, tsconfigPath, rootNames);
  const unknown = (reason: string): TypeAwareReport => ({
    schemaVersion: "1.0",
    graphHash: snapshot.graphHash,
    tsVersion: ts.version,
    programHash: hash,
    candidates: candidates
      .map((candidate) => ({ candidate: candidate.candidate, status: "unknown" as const, reason }))
      .sort((left, right) => compareText(left.candidate, right.candidate)),
    summary: {
      confirmedDead: 0,
      confirmedLive: 0,
      unknown: candidates.length,
    },
  });
  if (error) return unknown(`compiler-error: ${error}`);
  if (rootNames.length > maxProgramFiles) {
    return unknown(`program-too-large: ${rootNames.length} files exceeds ${maxProgramFiles}`);
  }
  if (Date.now() - started > timeoutMs) return unknown("timeout");
  if (hasCompilerError(program)) return unknown("compiler-error");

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

  const records: TypeAwareRecord[] = [];
  for (const candidate of candidates) {
    if (!candidate.name || candidate.name === "__module__") {
      records.push({ candidate: candidate.candidate, status: "unknown", reason: "module record" });
      continue;
    }
    if (isDeclarationFile(candidate.file)) {
      records.push({ candidate: candidate.candidate, status: "confirmed-live", reason: "declaration file" });
      continue;
    }
    const result = referenced(program, resolve(root, candidate.file), candidate.name);
    if (result.live || result.override || result.interfaceMember) {
      const reason = result.interfaceMember
        ? "interface contract"
        : result.override
          ? "override"
          : result.typeOnly
            ? "type-only reference"
            : "reference in the program";
      records.push({ candidate: candidate.candidate, status: "confirmed-live", reason });
    } else {
      records.push({ candidate: candidate.candidate, status: "confirmed-dead", reason: "no type reference" });
    }
  }
  records.sort((left, right) => compareText(left.candidate, right.candidate));
  const report: TypeAwareReport = {
    schemaVersion: "1.0",
    graphHash: snapshot.graphHash,
    tsVersion: ts.version,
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
