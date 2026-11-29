import { readFileSync } from "node:fs";

/**
 * Parse JSON with comments and trailing commas.
 *
 * Migration configs in the wild are JSONC. This is deliberately a small,
 * deterministic reader: it never evaluates JavaScript and never accepts
 * single-quoted strings or unquoted keys.
 */
export function parseJsonc(text: string): unknown {
  let output = "";
  let index = 0;
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  while (index < text.length) {
    const ch = text[index]!;
    const next = text[index + 1];
    if (lineComment) {
      if (ch === "\n") {
        lineComment = false;
        output += "\n";
      }
      index += 1;
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") {
        blockComment = false;
        index += 2;
        continue;
      }
      if (ch === "\n") output += "\n";
      index += 1;
      continue;
    }
    if (inString) {
      output += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      output += ch;
      index += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      lineComment = true;
      index += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockComment = true;
      index += 2;
      continue;
    }
    output += ch;
    index += 1;
  }
  return JSON.parse(stripTrailingCommas(output));
}

function stripTrailingCommas(text: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (inString) {
      output += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      output += ch;
      continue;
    }
    if (ch === ",") {
      let cursor = index + 1;
      while (cursor < text.length && /\s/.test(text[cursor]!)) cursor += 1;
      if (text[cursor] === "}" || text[cursor] === "]") continue;
    }
    output += ch;
  }
  return output;
}

export function readJsonc(path: string): unknown {
  return parseJsonc(readFileSync(path, "utf8"));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringArray(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

export function positiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return undefined;
  return value;
}

export function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}
