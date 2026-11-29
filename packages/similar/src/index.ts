/**
 * Opt-in semantic similarity candidates.
 *
 * Similarity is a review aid, never proof. The default model is a pinned,
 * deterministic structural embedding: identifiers, numbers, and strings are
 * normalized, then token shingles are hashed into a fixed vector. That keeps
 * the result reproducible and offline while still surfacing functions with the
 * same shape. A user-provided command can replace the model.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Code-point comparison. Never use locale collation in analysis output. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export const SIMILAR_MODEL = "shrike-structural-v1";
export const SIMILAR_MODEL_VERSION = "1";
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
  const bodies = symbols.map((symbol) => ({
    symbol,
    text: readBody(root, symbol),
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
    : bodies.map((body, index) => cached[index] ?? embed(body.text));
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
  for (let left = 0; left < symbols.length; left += 1) {
    for (let right = left + 1; right < symbols.length; right += 1) {
      const score = cosine(vectors[left]!, vectors[right]!);
      if (score < threshold) continue;
      candidates.push({
        a: symbols[left]!.key,
        b: symbols[right]!.key,
        score: Math.round(score * 10_000) / 10_000,
        disclaimer: "candidate, not proof; review both functions",
      });
    }
  }
  candidates.sort((left, right) =>
    right.score - left.score ||
    compareText(left.a, right.a) ||
    compareText(left.b, right.b),
  );
  const diagnostics = candidates.length > maxCandidates
    ? [{ code: "candidates-truncated", message: `kept ${maxCandidates} of ${candidates.length} candidates` }]
    : [];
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

function readBody(root: string, symbol: SimilarSymbol): string {
  const path = join(root, symbol.file);
  if (!existsSync(path)) return "";
  const bytes = readFileSync(path);
  return bytes.subarray(symbol.span.start, symbol.span.end).toString("utf8");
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

/** Structural embedding: normalized token 3-grams hashed into 256 buckets. */
export function embed(text: string): number[] {
  const tokens = normalizeTokens(text);
  const vector = new Array<number>(DIMENSIONS).fill(0);
  if (tokens.length === 0) return vector;
  for (let index = 0; index < tokens.length; index += 1) {
    const shingle = tokens.slice(index, index + 3).join(" ");
    const bucket = fnv1a(shingle) % DIMENSIONS;
    vector[bucket] = (vector[bucket] ?? 0) + 1;
  }
  const norm = Math.sqrt(vector.reduce((total, value) => total + value * value, 0));
  if (norm === 0) return vector;
  return vector.map((value) => value / norm);
}

function normalizeTokens(text: string): string[] {
  const masked = maskCommentsAndStrings(text);
  const tokens: string[] = [];
  const pattern = /[A-Za-z_$][A-Za-z0-9_$]*|\d+(?:\.\d+)?|[^\s]/g;
  for (const match of masked.matchAll(pattern)) {
    const token = match[0];
    if (/^[A-Za-z_$]/.test(token)) {
      tokens.push(KEYWORDS.has(token) ? token : "ID");
    } else if (/^\d/.test(token)) {
      tokens.push("NUM");
    } else {
      tokens.push(token);
    }
  }
  return tokens;
}

const KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue",
  "default", "delete", "do", "else", "export", "extends", "finally", "for",
  "from", "function", "if", "import", "in", "instanceof", "let", "new",
  "of", "return", "static", "switch", "throw", "try", "typeof", "var",
  "void", "while", "with", "yield", "true", "false", "null", "undefined",
]);

function maskCommentsAndStrings(text: string): string {
  let output = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    const next = text[index + 1];
    if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      output += " ";
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1;
      index += 2;
      output += " ";
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      index += 1;
      while (index < text.length) {
        if (text[index] === "\\") { index += 2; continue; }
        if (text[index] === quote) { index += 1; break; }
        index += 1;
      }
      output += " STR ";
      continue;
    }
    output += char;
    index += 1;
  }
  return output;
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
