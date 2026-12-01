/**
 * Opt-in semantic similarity candidates.
 *
 * Similarity is a review aid, never proof. The default model is a pinned,
 * deterministic structural embedding: the TypeScript AST node-kind sequence
 * drops identifiers, literals, comments, and formatting, then 3-grams are
 * hashed into a fixed vector. MinHash banding proposes pairs before an exact
 * cosine check, so 10k functions need not compare all pairs. A user-provided
 * command can replace the model.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { lazyTypeScript } from "@shrike/ts-runtime";
import type * as TypeScript from "typescript";

let analysisRoot = process.cwd();
const ts = lazyTypeScript(() => analysisRoot);

/** Code-point comparison. Never use locale collation in analysis output. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export const SIMILAR_MODEL = "shrike-structural-v2";
export const SIMILAR_MODEL_VERSION = "2";
export const DEFAULT_THRESHOLD = 0.85;
export const DEFAULT_MAX_CANDIDATES = 200;

export interface SimilarSymbol {
  key: string;
  name: string;
  kind: string;
  file: string;
  span: { start: number; end: number };
}

export interface SimilarInput {
  files: Array<{ path: string; contentHash?: string }>;
  symbols: SimilarSymbol[];
}

export interface SimilarCandidate {
  a: string;
  b: string;
  score: number;
  disclaimer: string;
}

export interface SimilarReport {
  schemaVersion: "1.0";
  kind: "similar";
  model: string;
  threshold: number;
  inputHash: string;
  candidates: SimilarCandidate[];
  diagnostics: Array<{ code: string; message: string }>;
}

export interface SimilarOptions {
  model?: string;
  threshold?: number;
  maxCandidates?: number;
  cacheDir?: string | null;
  /** Optional command that receives a JSON array of texts and returns vectors. */
  command?: string | null;
  timeoutMs?: number;
}

export class SimilarUnavailableError extends Error {
  readonly code = "similar_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "SimilarUnavailableError";
  }
}

const FUNCTION_KINDS = new Set(["function", "method", "class", "arrow"]);

export async function analyzeSimilar(
  root: string,
  input: SimilarInput,
  options: SimilarOptions = {},
): Promise<SimilarReport> {
  analysisRoot = root;
  const model = options.model ?? SIMILAR_MODEL;
  if (model !== SIMILAR_MODEL && !options.command) {
    throw new SimilarUnavailableError(
      `model ${model} is not installed; pass --command to provide embeddings`,
    );
  }
  const threshold = normalizeThreshold(options.threshold);
  const symbols = input.symbols
    .filter((symbol) => FUNCTION_KINDS.has(symbol.kind))
    .filter((symbol) => symbol.span.end > symbol.span.start)
    .sort((left, right) => compareText(left.key, right.key));
  const contentHashes = new Map(input.files.map((file) => [file.path, file.contentHash ?? null]));
  const bodies = readBodies(root, symbols).map((text, index) => ({
    symbol: symbols[index]!,
    text,
    shingles: structuralShingles(text),
  }));
  const inputHash = hashInput(model, bodies.map((body) => `${body.symbol.key}\0${body.text}`));
  const cacheDir = options.cacheDir === null
    ? null
    : options.cacheDir ?? join(root, ".shrike", "cache", "similar");
  const cached = cacheDir && !options.command
    ? bodies.map((body) => {
      const contentHash = contentHashes.get(body.symbol.file);
      return contentHash ? readCache(cacheDir, model, contentHash, body.symbol) : null;
    })
    : bodies.map(() => null);
  const vectors = options.command
    ? await commandEmbeddings(options.command, bodies.map((body) => body.text), options.timeoutMs ?? 60_000)
    : bodies.map((body, index) => cached[index] ?? embedShingles(body.shingles));
  if (cacheDir && !options.command) {
    for (let index = 0; index < bodies.length; index += 1) {
      const body = bodies[index]!;
      if (cached[index]) continue;
      const contentHash = contentHashes.get(body.symbol.file);
      if (!contentHash) continue;
      writeCache(cacheDir, model, contentHash, body.symbol, vectors[index]!);
    }
  }

  const candidates: SimilarCandidate[] = [];
  const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const signatures = options.command
    ? null
    : bodies.map((body) => minhashShingles(body.shingles));
  const pairs = signatures === null || threshold < 0.1
    ? allPairs(symbols.length)
    : lshPairs(signatures, threshold);
  for (const [left, right] of pairs.pairs) {
    const score = cosine(vectors[left]!, vectors[right]!);
    if (score < threshold) continue;
    candidates.push({
      a: symbols[left]!.key,
      b: symbols[right]!.key,
      score: Math.round(score * 10_000) / 10_000,
      disclaimer: "candidate, not proof; review both functions",
    });
  }
  candidates.sort((left, right) =>
    right.score - left.score ||
    compareText(left.a, right.a) ||
    compareText(left.b, right.b),
  );
  const diagnostics: SimilarReport["diagnostics"] = [];
  if (pairs.truncated) {
    diagnostics.push({
      code: "candidates-truncated",
      message: `pair generation stopped after ${MAX_PAIR_CANDIDATES} candidate pairs`,
    });
  } else if (candidates.length > maxCandidates) {
    diagnostics.push({
      code: "candidates-truncated",
      message: `kept ${maxCandidates} of ${candidates.length} candidates`,
    });
  }
  return {
    schemaVersion: "1.0",
    kind: "similar",
    model,
    threshold,
    inputHash,
    candidates: candidates.slice(0, maxCandidates),
    diagnostics,
  };
}

function normalizeThreshold(value: number | undefined): number {
  if (value === undefined) return DEFAULT_THRESHOLD;
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error("threshold must be between 0 and 1");
  }
  return value;
}

function readBodies(root: string, symbols: readonly SimilarSymbol[]): string[] {
  const files = new Map<string, Buffer>();
  return symbols.map((symbol) => {
    let bytes = files.get(symbol.file);
    if (bytes === undefined) {
      const path = join(root, symbol.file);
      bytes = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
      files.set(symbol.file, bytes);
    }
    return bytes.subarray(symbol.span.start, symbol.span.end).toString("utf8");
  });
}

function hashInput(model: string, bodies: string[]): string {
  const hash = createHash("sha256");
  hash.update(model);
  hash.update("\0");
  for (const body of bodies) {
    hash.update(body);
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

const DIMENSIONS = 256;
const SIGNATURE_SIZE = 128;
const MAX_PAIR_CANDIDATES = 50_000;

/**
 * Structural embedding: an AST node-kind sequence with identifiers, literals,
 * comments, and formatting removed, then token 3-grams hashed into 256 buckets.
 */
export function embed(text: string): number[] {
  return embedShingles(structuralShingles(text));
}

function embedShingles(shingles: readonly string[]): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  for (const shingle of shingles) {
    const bucket = fnv1a(shingle) % DIMENSIONS;
    vector[bucket] = (vector[bucket] ?? 0) + 1;
  }
  const norm = Math.sqrt(vector.reduce((total, value) => total + value * value, 0));
  if (norm === 0) return vector;
  return vector.map((value) => value / norm);
}

function structuralShingles(text: string): string[] {
  const sourceFile = ts.createSourceFile(
    "body.ts",
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const tokens: string[] = [];
  const visit = (node: TypeScript.Node): void => {
    tokens.push(String(node.kind));
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  const shingles: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    shingles.push(tokens.slice(index, index + 3).join(" "));
  }
  return shingles;
}

/** MinHash signature over the unique structural shingles of a body. */
function minhashShingles(shingles: readonly string[]): number[] {
  const signature = new Array<number>(SIGNATURE_SIZE).fill(0xffffffff);
  const seen = new Set<string>();
  for (const shingle of shingles) {
    if (seen.has(shingle)) continue;
    seen.add(shingle);
    const base = fnv1a(shingle);
    for (let index = 0; index < SIGNATURE_SIZE; index += 1) {
      const hash = mix32(base, index);
      if (hash < signature[index]!) signature[index] = hash;
    }
  }
  return signature;
}

function mix32(value: number, seed: number): number {
  let hash = (value ^ Math.imul(seed + 1, 0x9e3779b1)) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35) >>> 0;
  return (hash ^ (hash >>> 16)) >>> 0;
}

interface PairSet {
  pairs: Array<[number, number]>;
  truncated: boolean;
}

function allPairs(count: number): PairSet {
  const pairs: Array<[number, number]> = [];
  let truncated = false;
  for (let left = 0; left < count; left += 1) {
    for (let right = left + 1; right < count; right += 1) {
      if (pairs.length >= MAX_PAIR_CANDIDATES) {
        truncated = true;
        break;
      }
      pairs.push([left, right]);
    }
    if (truncated) break;
  }
  return { pairs, truncated };
}

/**
 * Band the MinHash signatures and keep only pairs that collide in at least one
 * band. The band shape follows the requested threshold; exact cosine still
 * decides whether a pair is a candidate.
 */
function lshPairs(signatures: number[][], threshold: number): PairSet {
  const rows = threshold >= 0.9 ? 8 : threshold >= 0.7 ? 4 : 2;
  const bands = Math.max(1, Math.floor(SIGNATURE_SIZE / rows));
  const buckets = new Map<string, number[]>();
  for (let index = 0; index < signatures.length; index += 1) {
    const signature = signatures[index]!;
    for (let band = 0; band < bands; band += 1) {
      const start = band * rows;
      const key = `${band}:${signature.slice(start, start + rows).join(",")}`;
      const bucket = buckets.get(key);
      if (bucket) bucket.push(index);
      else buckets.set(key, [index]);
    }
  }
  const seen = new Set<string>();
  const pairs: Array<[number, number]> = [];
  let truncated = false;
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    for (let left = 0; left < bucket.length; left += 1) {
      for (let right = left + 1; right < bucket.length; right += 1) {
        const a = Math.min(bucket[left]!, bucket[right]!);
        const b = Math.max(bucket[left]!, bucket[right]!);
        const key = `${a}:${b}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (pairs.length >= MAX_PAIR_CANDIDATES) {
          truncated = true;
          break;
        }
        pairs.push([a, b]);
      }
      if (truncated) break;
    }
    if (truncated) break;
  }
  pairs.sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  return { pairs, truncated };
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function cosine(left: number[], right: number[]): number {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < length; index += 1) {
    dot += left[index]! * right[index]!;
    leftNorm += left[index]! * left[index]!;
    rightNorm += right[index]! * right[index]!;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

export function cacheKey(
  model: string,
  contentHash: string,
  symbol: SimilarSymbol,
): string {
  return createHash("sha256")
    .update(model).update("\0").update(contentHash).update("\0").update(symbol.key)
    .digest("hex");
}

/** Read a cached vector, rejecting malformed or mismatched entries. */
export function readCache(
  cacheDir: string,
  model: string,
  contentHash: string,
  symbol: SimilarSymbol,
): number[] | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(
      join(cacheDir, model, `${cacheKey(model, contentHash, symbol)}.json`), "utf8",
    ));
    if (typeof parsed !== "object" || parsed === null) return null;
    const entry = parsed as Record<string, unknown>;
    if (entry.model !== model || entry.contentHash !== contentHash || entry.symbol !== symbol.key) {
      return null;
    }
    if (!Array.isArray(entry.vector) || !entry.vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
      return null;
    }
    return entry.vector as number[];
  } catch {
    return null;
  }
}

export function writeCache(
  cacheDir: string,
  model: string,
  contentHash: string,
  symbol: SimilarSymbol,
  vector: number[],
): void {
  const path = join(cacheDir, model, `${cacheKey(model, contentHash, symbol)}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ model, contentHash, symbol: symbol.key, vector })}\n`);
}

async function commandEmbeddings(
  command: string,
  texts: string[],
  timeoutMs: number,
): Promise<number[][]> {
  const { spawn } = await import("node:child_process");
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(command, { shell: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, timeoutMs);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.end(JSON.stringify(texts));
  });
  if (result.code !== 0) {
    throw new SimilarUnavailableError(
      `embedding command failed (${result.code}): ${result.stderr.trim().slice(0, 200)}`,
    );
  }
  const parsed = JSON.parse(result.stdout) as unknown;
  if (!Array.isArray(parsed) || parsed.length !== texts.length) {
    throw new SimilarUnavailableError("embedding command must return one vector per text");
  }
  return parsed.map((vector) => {
    if (!Array.isArray(vector) || !vector.every((value) => typeof value === "number")) {
      throw new SimilarUnavailableError("embedding vectors must be numeric arrays");
    }
    return vector as number[];
  });
}
