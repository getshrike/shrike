import { isAbsolute, resolve } from "node:path";

/** A path that is not a safe repository-relative path. */
export class SafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafePathError";
  }
}

/**
 * Normalize a repository-relative path and reject anything that could escape
 * the repository. The engine is a separate process; its paths are data.
 */
export function safeRelativePath(input: string): string {
  const normalized = input.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normalized.length === 0) throw new SafePathError("empty file path");
  if (isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("/")) {
    throw new SafePathError(`absolute file path is not allowed: ${input}`);
  }
  const parts = normalized.split("/");
  if (parts.some((part) => part === "..")) {
    throw new SafePathError(`path traversal is not allowed: ${input}`);
  }
  const clean = parts.filter((part) => part.length > 0 && part !== ".").join("/");
  if (clean.length === 0) throw new SafePathError(`invalid file path: ${input}`);
  return clean;
}

/** Resolve a repository-relative path and prove it stays inside the root. */
export function resolveInside(root: string, input: string): string {
  const clean = safeRelativePath(input);
  const base = resolve(root);
  const target = resolve(base, clean);
  const prefix = base.endsWith("/") ? base : `${base}/`;
  if (target !== base && !target.startsWith(prefix)) {
    throw new SafePathError(`path escapes the repository: ${input}`);
  }
  return target;
}
