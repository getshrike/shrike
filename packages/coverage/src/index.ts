import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Coverage ingestion.
 *
 * Coverage is positive evidence of liveness, never deletion authority. A file
 * with no coverage record is `unknown`, not `uncovered`, and no coverage file
 * can create a cleanup candidate.
 */

/** Code-point comparison. Never use locale collation in analysis output. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export type CoverageStatus = "covered" | "uncovered" | "partial" | "unknown";
export type CoverageFormat = "istanbul" | "v8" | "normalized" | "mixed";

export interface CoverageSymbol {
  key: string;
  file: string;
  span: { start: number; end: number; line: number; column: number };
  lines: number;
}

export interface CoverageSnapshot {
  symbols: CoverageSymbol[];
  files: Array<{ path: string }>;
  /** Symbols proven live by reachability. Enables cold-code advisories. */
  live?: string[];
}

export interface CoverageRecord {
  symbol: string;
  file: string;
  status: CoverageStatus;
}

export interface CoverageAdvisory {
  code: "cold-code";
  symbol: string;
  file: string;
}

export interface CoverageFileRecord {
  file: string;
  status: CoverageStatus;
  symbols: number;
  covered: number;
}

export interface CoverageReport {
  schemaVersion: "1.1";
  inputHash: string;
  format: CoverageFormat;
  records: CoverageRecord[];
  advisories: CoverageAdvisory[];
  files: CoverageFileRecord[];
  summary: {
    files: number;
    symbols: number;
    covered: number;
    uncovered: number;
    partial: number;
    unknown: number;
  };
}

export interface CoverageInput {
  /** File or directory containing coverage output. */
  path: string;
}

interface ByteRange {
  start: number;
  end: number;
  count: number;
}

interface LineRange {
  start: number;
  end: number;
  count: number;
}

interface FileCoverage {
  file: string;
  byteRanges: ByteRange[];
  lineRanges: LineRange[];
  format: CoverageFormat;
}

interface ParsedInput {
  files: FileCoverage[];
  format: CoverageFormat;
  hashInput: unknown;
}

function normalizePath(root: string, value: string): string {
  let path = value;
  if (path.startsWith("file://")) {
    try {
      path = fileURLToPath(path);
    } catch {
      // Keep the raw URL; it will not join and stays unknown.
    }
  }
  path = path.split("\\").join("/");
  const absoluteRoot = resolve(root).split(sep).join("/");
  if (path.startsWith(absoluteRoot)) {
    path = path.slice(absoluteRoot.length);
  } else if (path.startsWith("/")) {
    const marker = `/${relative("/", path).split(sep).join("/")}`;
    // An absolute path outside the repository cannot be mapped. Keep the
    // basename so it stays a deterministic unknown record instead of leaking
    // the host path.
    path = marker.split("/").slice(-2).join("/");
  }
  return path.replace(/^\.\//, "").replace(/^\/+/, "");
}

function addIstanbul(root: string, parsed: unknown): FileCoverage[] {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const files: FileCoverage[] = [];
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const record = value as Record<string, unknown>;
    const statementMap = record.statementMap;
    const counts = record.s as Record<string, number> | undefined;
    if (typeof statementMap !== "object" || statementMap === null || counts === undefined) continue;
    const lineRanges: LineRange[] = [];
    for (const [id, statement] of Object.entries(statementMap as Record<string, unknown>)) {
      if (typeof statement !== "object" || statement === null) continue;
      const range = statement as { start?: { line?: number }; end?: { line?: number } };
      const start = range.start?.line;
      const end = range.end?.line;
      if (typeof start !== "number" || typeof end !== "number") continue;
      lineRanges.push({ start, end: Math.max(start, end), count: counts[id] ?? 0 });
    }
    files.push({
      file: normalizePath(root, typeof record.path === "string" ? record.path : key),
      byteRanges: [],
      lineRanges,
      format: "istanbul",
    });
  }
  return files;
}

function addV8(root: string, parsed: unknown): FileCoverage[] {
  if (typeof parsed !== "object" || parsed === null) return [];
  const result = (parsed as { result?: unknown }).result;
  if (!Array.isArray(result)) return [];
  const files: FileCoverage[] = [];
  for (const script of result) {
    if (typeof script !== "object" || script === null) continue;
    const record = script as { url?: unknown; functions?: unknown };
    if (typeof record.url !== "string" || !Array.isArray(record.functions)) continue;
    const byteRanges: ByteRange[] = [];
    for (const fn of record.functions) {
      if (typeof fn !== "object" || fn === null) continue;
      const ranges = (fn as { ranges?: unknown }).ranges;
      if (!Array.isArray(ranges)) continue;
      for (const range of ranges) {
        if (typeof range !== "object" || range === null) continue;
        const item = range as { startOffset?: unknown; endOffset?: unknown; count?: unknown };
        if (
          typeof item.startOffset !== "number" ||
          typeof item.endOffset !== "number" ||
          typeof item.count !== "number"
        ) continue;
        byteRanges.push({ start: item.startOffset, end: item.endOffset, count: item.count });
      }
    }
    files.push({
      file: normalizePath(root, record.url),
      byteRanges,
      lineRanges: [],
      format: "v8",
    });
  }
  return files;
}

function addNormalized(root: string, parsed: unknown): FileCoverage[] {
  if (typeof parsed !== "object" || parsed === null) return [];
  const files = (parsed as { files?: unknown }).files;
  if (typeof files !== "object" || files === null || Array.isArray(files)) return [];
  const output: FileCoverage[] = [];
  for (const [key, value] of Object.entries(files as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const record = value as { functions?: unknown; ranges?: unknown };
    const byteRanges: ByteRange[] = [];
    if (Array.isArray(record.ranges)) {
      for (const range of record.ranges) {
        if (typeof range !== "object" || range === null) continue;
        const item = range as { start?: unknown; end?: unknown; count?: unknown };
        if (typeof item.start === "number" && typeof item.end === "number" && typeof item.count === "number") {
          byteRanges.push({ start: item.start, end: item.end, count: item.count });
        }
      }
    }
    if (Array.isArray(record.functions)) {
      for (const fn of record.functions) {
        if (typeof fn !== "object" || fn === null) continue;
        const item = fn as { start?: unknown; end?: unknown; count?: unknown };
        if (typeof item.start === "number" && typeof item.end === "number" && typeof item.count === "number") {
          byteRanges.push({ start: item.start, end: item.end, count: item.count });
        }
      }
    }
    output.push({
      file: normalizePath(root, key),
      byteRanges,
      lineRanges: [],
      format: "normalized",
    });
  }
  return output;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function parseFile(root: string, path: string): ParsedInput {
  const parsed = readJson(path);
  const files = [
    ...addIstanbul(root, parsed),
    ...addV8(root, parsed),
    ...addNormalized(root, parsed),
  ];
  const formats = new Set(files.map((file) => file.format));
  const format: CoverageFormat = formats.size === 0
    ? "normalized"
    : formats.size > 1
      ? "mixed"
      : [...formats][0] as CoverageFormat;
  return { files, format, hashInput: parsed };
}

function jsonFiles(directory: string): string[] {
  const output: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => compareText(a.name, b.name))) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith(".json")) output.push(path);
    }
  };
  walk(directory);
  return output;
}

function parseInput(root: string, path: string): ParsedInput {
  const absolute = resolve(root, path);
  if (!existsSync(absolute)) throw new Error(`coverage input does not exist: ${path}`);
  const paths = statSync(absolute).isDirectory() ? jsonFiles(absolute) : [absolute];
  const files: FileCoverage[] = [];
  const hashes: unknown[] = [];
  const formats = new Set<CoverageFormat>();
  for (const file of paths) {
    const parsed = parseFile(root, file);
    files.push(...parsed.files);
    hashes.push(parsed.hashInput);
    formats.add(parsed.format);
  }
  const format: CoverageFormat = formats.size === 0
    ? "normalized"
    : formats.size > 1
      ? "mixed"
      : [...formats][0] as CoverageFormat;
  return { files, format, hashInput: hashes };
}

function positive(ranges: Array<{ count: number }>): boolean {
  return ranges.some((range) => range.count > 0);
}

function statusFor(
  file: FileCoverage | undefined,
  symbol: CoverageSymbol,
): CoverageStatus {
  if (!file) return "unknown";
  const startLine = symbol.span.line;
  const endLine = symbol.span.line + Math.max(1, symbol.lines) - 1;
  let covered = false;
  let uncovered = false;
  if (file.byteRanges.length > 0) {
    for (const range of file.byteRanges) {
      const overlaps = range.start < symbol.span.end && symbol.span.start < range.end;
      if (!overlaps) continue;
      if (range.count > 0) covered = true;
      else uncovered = true;
    }
  } else {
    for (const range of file.lineRanges) {
      const overlaps = range.start <= endLine && startLine <= range.end;
      if (!overlaps) continue;
      if (range.count > 0) covered = true;
      else uncovered = true;
    }
  }
  if (covered && uncovered) return "partial";
  if (covered) return "covered";
  return "uncovered";
}

function fileStatus(file: FileCoverage): CoverageStatus {
  const covered = positive(file.byteRanges) || positive(file.lineRanges);
  return covered ? "covered" : "uncovered";
}

/** Normalize one coverage input against a snapshot. Pure and deterministic. */
export function analyzeCoverage(
  root: string,
  snapshot: CoverageSnapshot,
  input: CoverageInput,
): CoverageReport {
  const parsed = parseInput(root, input.path);
  const byFile = new Map<string, FileCoverage>();
  for (const file of parsed.files) {
    if (!byFile.has(file.file)) byFile.set(file.file, file);
  }
  const records: CoverageRecord[] = snapshot.symbols.map((symbol) => ({
    symbol: symbol.key,
    file: symbol.file,
    status: statusFor(byFile.get(symbol.file), symbol),
  })).sort((left, right) =>
    compareText(left.file, right.file) || compareText(left.symbol, right.symbol));

  const fileRecords: CoverageFileRecord[] = [];
  const files = new Set([...snapshot.files.map((file) => file.path), ...byFile.keys()]);
  for (const file of [...files].sort()) {
    const coverage = byFile.get(file);
    const symbols = records.filter((record) => record.file === file);
    fileRecords.push({
      file,
      status: coverage ? fileStatus(coverage) : "unknown",
      symbols: symbols.length,
      covered: symbols.filter((record) => record.status === "covered").length,
    });
  }

  const summary = {
    files: fileRecords.length,
    symbols: records.length,
    covered: records.filter((record) => record.status === "covered").length,
    uncovered: records.filter((record) => record.status === "uncovered").length,
    partial: records.filter((record) => record.status === "partial").length,
    unknown: records.filter((record) => record.status === "unknown").length,
  };
  const live = new Set(snapshot.live ?? []);
  const advisories: CoverageAdvisory[] = records
    .filter((record) => record.status === "uncovered" && live.has(record.symbol))
    .map((record) => ({ code: "cold-code" as const, symbol: record.symbol, file: record.file }))
    .sort((left, right) =>
      compareText(left.file, right.file) || compareText(left.symbol, right.symbol));
  const inputHash = `sha256:${createHash("sha256")
    .update(JSON.stringify(parsed.hashInput))
    .digest("hex")}`;
  return {
    schemaVersion: "1.1",
    inputHash,
    format: parsed.format,
    records,
    advisories,
    files: fileRecords,
    summary,
  };
}
