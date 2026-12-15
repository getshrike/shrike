import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import type { SurfaceCandidate, SurfaceKind, SurfaceReport } from "@shrike/surface";
import { CliError, ExitCode } from "./errors.ts";
import { resolveInside } from "./safe-path.ts";
import { contentLineCount, lineAt } from "./apply.ts";

/** One exact text edit a surface action may apply. */
export interface SurfaceEdit {
  /** UTF-16 index in the original file. */
  start: number;
  end: number;
  startLine: number;
  endLine: number;
}

/** One candidate's transform. Assets delete a whole file; keys edit text. */
export interface SurfaceRemoval {
  subject: string;
  action: string;
  kind: SurfaceKind;
  file: string;
  key: string;
  edits: SurfaceEdit[];
  /** Lines that disappear from the text; zero for a binary asset. */
  lines: number;
  wholeFile: boolean;
  binary: boolean;
}

interface JsonMemberNode {
  key: string;
  keyStart: number;
  value: JsonValueNode;
  comma: number | null;
}

interface JsonValueNode {
  kind: "object" | "array" | "scalar";
  start: number;
  end: number;
  members: JsonMemberNode[];
  elements: JsonValueNode[];
}

class JsonSpanParser {
  private index = 0;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  parse(): JsonValueNode {
    const value = this.value();
    this.skip();
    if (this.index !== this.text.length) {
      throw new Error(`trailing JSON at ${this.index}`);
    }
    return value;
  }

  private skip(): void {
    while (this.index < this.text.length && /\s/.test(this.text[this.index] ?? "")) {
      this.index += 1;
    }
  }

  private value(): JsonValueNode {
    this.skip();
    const start = this.index;
    const char = this.text[this.index];
    if (char === "{") return this.object();
    if (char === "[") return this.array();
    if (char === '"') {
      this.string();
      return { kind: "scalar", start, end: this.index, members: [], elements: [] };
    }
    const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
      this.text.slice(this.index),
    );
    if (!match) throw new Error(`invalid JSON value at ${this.index}`);
    this.index += match[0].length;
    return { kind: "scalar", start, end: this.index, members: [], elements: [] };
  }

  private string(): void {
    if (this.text[this.index] !== '"') throw new Error(`expected a string at ${this.index}`);
    this.index += 1;
    while (this.index < this.text.length) {
      const char = this.text[this.index];
      if (char === "\\") {
        this.index += 2;
        continue;
      }
      this.index += 1;
      if (char === '"') return;
    }
    throw new Error("unterminated JSON string");
  }

  private object(): JsonValueNode {
    const start = this.index;
    this.index += 1;
    const members: JsonMemberNode[] = [];
    this.skip();
    if (this.text[this.index] === "}") {
      this.index += 1;
      return { kind: "object", start, end: this.index, members, elements: [] };
    }
    while (true) {
      this.skip();
      const keyStart = this.index;
      this.string();
      const keyEnd = this.index;
      const key = JSON.parse(this.text.slice(keyStart, keyEnd)) as string;
      this.skip();
      if (this.text[this.index] !== ":") throw new Error(`expected ':' at ${this.index}`);
      this.index += 1;
      const value = this.value();
      this.skip();
      let comma: number | null = null;
      if (this.text[this.index] === ",") {
        comma = this.index;
        this.index += 1;
      }
      members.push({ key, keyStart, value, comma });
      this.skip();
      if (this.text[this.index] === "}") {
        this.index += 1;
        return { kind: "object", start, end: this.index, members, elements: [] };
      }
      if (comma === null) throw new Error(`expected ',' or '}' at ${this.index}`);
    }
  }

  private array(): JsonValueNode {
    const start = this.index;
    this.index += 1;
    const elements: JsonValueNode[] = [];
    this.skip();
    if (this.text[this.index] === "]") {
      this.index += 1;
      return { kind: "array", start, end: this.index, members: [], elements };
    }
    while (true) {
      elements.push(this.value());
      this.skip();
      if (this.text[this.index] === ",") {
        this.index += 1;
        continue;
      }
      if (this.text[this.index] === "]") {
        this.index += 1;
        return { kind: "array", start, end: this.index, members: [], elements };
      }
      throw new Error(`expected ',' or ']' at ${this.index}`);
    }
  }
}

interface MemberMatch {
  member: JsonMemberNode;
  parent: JsonValueNode;
}

/**
 * Find a flattened JSON path. A literal dotted key and a nested object can
 * produce the same flattened name; if both exist the match is ambiguous and
 * the caller must fail closed.
 */
function findMember(node: JsonValueNode, path: string): MemberMatch | null {
  if (node.kind !== "object") return null;
  const matches: MemberMatch[] = [];
  for (const member of node.members) {
    if (member.key === path) matches.push({ member, parent: node });
    if (path.startsWith(`${member.key}.`)) {
      const nested = findMember(member.value, path.slice(member.key.length + 1));
      if (nested) matches.push(nested);
    }
  }
  return matches.length === 1 ? matches[0] ?? null : null;
}

function lineStartAt(text: string, index: number): number {
  return text.lastIndexOf("\n", index - 1) + 1;
}

function lineEndAt(text: string, index: number): number {
  const newline = text.indexOf("\n", index);
  return newline === -1 ? text.length : newline;
}

function editAt(text: string, start: number, end: number): SurfaceEdit {
  return {
    start,
    end,
    startLine: lineAt(text, start),
    endLine: lineAt(text, Math.max(start, end - 1)),
  };
}

/**
 * Exact edits that remove one JSON property. The property must own its lines
 * so the edit deletes whole lines instead of leaving a reformatted fragment.
 * Removing the last property also removes the comma before it; that previous
 * line is a planned span because the diff modifies it.
 */
export function jsonKeyRemoval(text: string, keyPath: string): SurfaceEdit[] | null {
  let root: JsonValueNode;
  try {
    root = new JsonSpanParser(text).parse();
  } catch {
    return null;
  }
  const found = findMember(root, keyPath);
  if (!found) return null;
  const { member, parent } = found;
  const lineStart = lineStartAt(text, member.keyStart);
  const lineEnd = lineEndAt(text, member.value.end);
  if (text.slice(lineStart, member.keyStart).trim() !== "") return null;
  const trailing = text.slice(member.value.end, lineEnd).trim();
  if (trailing !== "" && trailing !== ",") return null;

  const edits = [editAt(text, lineStart, lineEnd < text.length ? lineEnd + 1 : lineEnd)];
  if (member.comma === null) {
    const index = parent.members.indexOf(member);
    if (index > 0) {
      const previous = parent.members[index - 1];
      if (previous?.comma !== null && previous?.comma !== undefined) {
        edits.push(editAt(text, previous.comma, previous.comma + 1));
      }
    }
  }
  return edits.sort((left, right) => left.start - right.start);
}

/** Exact edit for one env declaration line. */
export function envKeyRemoval(
  text: string,
  key: string,
  line: number,
): SurfaceEdit | null {
  const lines = text.split("\n");
  const index = line - 1;
  const value = lines[index];
  if (value === undefined) return null;
  const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(value);
  if (match?.[1] !== key) return null;
  const start = lines
    .slice(0, index)
    .reduce((total, current) => total + current.length + 1, 0);
  const end = start + value.length + (index < lines.length - 1 ? 1 : 0);
  return editAt(text, start, end);
}

function actionFor(kind: SurfaceKind): string {
  switch (kind) {
    case "unused-env-var":
      return "remove-env-var";
    case "unused-i18n-key":
      return "remove-i18n-key";
    case "unused-config-key":
      return "remove-config-key";
    case "unused-asset":
      return "remove-asset";
  }
}

function subjectFor(candidate: SurfaceCandidate): string {
  return candidate.kind === "unused-asset"
    ? candidate.file
    : `${candidate.file}#${candidate.key}`;
}

function readText(root: string, file: string): string | null {
  try {
    return readFileSync(resolveInside(root, file), "utf8");
  } catch {
    return null;
  }
}

function readBytes(root: string, file: string): Buffer | null {
  try {
    return readFileSync(resolveInside(root, file));
  } catch {
    return null;
  }
}

/**
 * Turn surface analysis into exact transforms. A candidate without a safe
 * whole-line edit is skipped, never guessed.
 */
export function surfaceRemovals(
  root: string,
  report: SurfaceReport,
): { removals: SurfaceRemoval[]; skipped: string[] } {
  const removals: SurfaceRemoval[] = [];
  const skipped: string[] = [];
  for (const candidate of report.candidates) {
    const subject = subjectFor(candidate);
    const action = actionFor(candidate.kind);
    if (candidate.kind === "unused-asset") {
      if ((candidate.deadReferrers ?? []).length > 0) {
        // A dead-only reference keeps the asset advisory until the dead
        // referrer is removed: deleting the asset first could change runtime
        // behavior if the dead code is still compiled or loaded.
        skipped.push(subject);
        continue;
      }
      const bytes = readBytes(root, candidate.file);
      if (bytes === null) {
        skipped.push(subject);
        continue;
      }
      const binary = bytes.includes(0);
      const lines = binary ? 0 : contentLineCount(bytes.toString("utf8"));
      removals.push({
        subject,
        action,
        kind: candidate.kind,
        file: candidate.file,
        key: candidate.key,
        edits: [],
        lines,
        wholeFile: true,
        binary,
      });
      continue;
    }
    const text = readText(root, candidate.file);
    if (text === null) {
      skipped.push(subject);
      continue;
    }
    if (candidate.kind === "unused-env-var") {
      const edit = envKeyRemoval(text, candidate.key, candidate.line);
      if (edit === null) {
        skipped.push(subject);
        continue;
      }
      removals.push({
        subject,
        action,
        kind: candidate.kind,
        file: candidate.file,
        key: candidate.key,
        edits: [edit],
        lines: 1,
        wholeFile: false,
        binary: false,
      });
      continue;
    }
    const edits = jsonKeyRemoval(text, candidate.key);
    if (edits === null) {
      skipped.push(subject);
      continue;
    }
    const primary = edits.reduce((longest, edit) =>
      edit.end - edit.start > longest.end - longest.start ? edit : longest);
    removals.push({
      subject,
      action,
      kind: candidate.kind,
      file: candidate.file,
      key: candidate.key,
      edits,
      lines: Math.max(1, primary.endLine - primary.startLine + 1),
      wholeFile: false,
      binary: false,
    });
  }
  removals.sort((left, right) =>
    left.file < right.file ? -1 : left.file > right.file ? 1
      : left.subject < right.subject ? -1 : left.subject > right.subject ? 1 : 0);
  skipped.sort();
  return { removals, skipped };
}

function mergeSurfaceEdits(file: string, edits: readonly SurfaceEdit[]): SurfaceEdit[] {
  const sorted = [...edits].sort((left, right) =>
    left.start - right.start || right.end - left.end);
  const merged: SurfaceEdit[] = [];
  for (const edit of sorted) {
    const previous = merged.at(-1);
    if (previous === undefined) {
      merged.push({ ...edit });
      continue;
    }
    if (edit.start >= previous.start && edit.end <= previous.end) continue;
    if (edit.start <= previous.start && edit.end >= previous.end) {
      merged[merged.length - 1] = { ...edit };
      continue;
    }
    if (edit.start < previous.end) {
      throw new CliError(
        ExitCode.COULD_NOT_RUN,
        "invalid-edit",
        `refusing an overlapping surface edit in ${file}`,
      );
    }
    merged.push({ ...edit });
  }
  return merged;
}

/**
 * Apply every removal to a worktree. Edits are applied from the end of each
 * file so earlier offsets stay valid. An overlapping or out-of-range edit
 * fails closed before any file is written.
 */
export function applySurfaceRemovals(
  root: string,
  removals: readonly SurfaceRemoval[],
): { lines: number; files: string[] } {
  const wholeFiles = new Map<string, SurfaceRemoval>();
  const editsByFile = new Map<string, SurfaceEdit[]>();
  for (const removal of removals) {
    if (removal.wholeFile) {
      wholeFiles.set(removal.file, removal);
      continue;
    }
    const list = editsByFile.get(removal.file) ?? [];
    list.push(...removal.edits);
    editsByFile.set(removal.file, list);
  }

  let lines = 0;
  const files: string[] = [];
  for (const file of [...wholeFiles.keys()].sort()) {
    let path: string;
    try {
      path = resolveInside(root, file);
    } catch (error) {
      throw new CliError(
        ExitCode.COULD_NOT_RUN,
        "invalid-path",
        `refusing to delete a path outside the repository: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!existsSync(path)) continue;
    lines += wholeFiles.get(file)?.lines ?? 0;
    rmSync(path);
    files.push(file);
  }

  for (const [file, edits] of [...editsByFile].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0)) {
    if (wholeFiles.has(file)) continue;
    let path: string;
    try {
      path = resolveInside(root, file);
    } catch (error) {
      throw new CliError(
        ExitCode.COULD_NOT_RUN,
        "invalid-path",
        `refusing to edit a path outside the repository: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!existsSync(path)) continue;
    const content = readFileSync(path, "utf8");
    const merged = mergeSurfaceEdits(file, edits);
    const sorted = [...merged].sort((left, right) =>
      right.start - left.start || right.end - left.end);
    for (const edit of sorted) {
      if (
        !Number.isInteger(edit.start) ||
        !Number.isInteger(edit.end) ||
        edit.start < 0 ||
        edit.end > content.length ||
        edit.end <= edit.start
      ) {
        throw new CliError(
          ExitCode.COULD_NOT_RUN,
          "invalid-edit",
          `refusing an invalid surface edit in ${file}`,
        );
      }
    }
    let output = content;
    for (const edit of sorted) {
      const removed = content.slice(edit.start, edit.end);
      const newlines = (removed.match(/\n/g) ?? []).length;
      if (newlines > 0) {
        lines += newlines;
      } else if (
        edit.end === content.length &&
        (edit.start === 0 || content[edit.start - 1] === "\n")
      ) {
        // The last line of a file without a trailing newline.
        lines += 1;
      }
      output = output.slice(0, edit.start) + output.slice(edit.end);
    }
    writeFileSync(path, output, "utf8");
    files.push(file);
  }
  return { lines, files: [...new Set(files)].sort() };
}

/** Planned line spans for deletion coverage. Binary files have no spans. */
export function plannedSurfaceSpans(
  removals: readonly SurfaceRemoval[],
): { file: string; startLine: number; endLine: number }[] {
  const spans: { file: string; startLine: number; endLine: number }[] = [];
  for (const removal of removals) {
    if (removal.binary) continue;
    if (removal.wholeFile) {
      spans.push({ file: removal.file, startLine: 1, endLine: Math.max(1, removal.lines) });
      continue;
    }
    for (const edit of removal.edits) {
      spans.push({ file: removal.file, startLine: edit.startLine, endLine: edit.endLine });
    }
  }
  return spans;
}
