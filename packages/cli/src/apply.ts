import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { EditsResult, FileEdits } from "@shrike/protocol";
import { utf8ByteOffsetToUtf16 } from "@shrike/protocol";
import type { Snapshot } from "./cli-types.ts";
import { requestEngine } from "./engine.ts";
import { CliError, ExitCode } from "./errors.ts";
import { compareText } from "./report/format.ts";
import { resolveInside } from "./safe-path.ts";

type Edit = { start: number; end: number };

function lineStartsOf(content: string): number[] {
  const starts = [0];
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] === "\n") starts.push(index + 1);
  }
  return starts;
}

function lineIndexAt(starts: number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (starts[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}

export interface ApplyOptions {
  /** Repository-relative files to delete whole, typically `snapshot.unusedFiles`. */
  wholeFiles?: readonly string[];
}

/** One exact byte span a verified action may remove. */
export interface SpanRemoval {
  file: string;
  /** UTF-8 byte offset, matching engine spans. */
  start: number;
  end: number;
}

/**
 * Remove exact declaration spans for actions that do not delete a whole
 * symbol, such as `clean --members`. The edit expands to whole lines and one
 * adjacent separator so removing a class member or enum variant leaves valid
 * syntax. Overlapping spans fail closed instead of guessing.
 */
export function removeSpans(
  root: string,
  removals: readonly SpanRemoval[],
): { lines: number; files: string[] } {
  const byFile = new Map<string, SpanRemoval[]>();
  for (const removal of removals) {
    const list = byFile.get(removal.file);
    if (list) list.push(removal);
    else byFile.set(removal.file, [removal]);
  }
  let lines = 0;
  const files: string[] = [];
  for (const [file, spans] of [...byFile].sort(([left], [right]) => compareText(left, right))) {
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
    const starts = lineStartsOf(content);
    const edits: Edit[] = [];
    for (const span of spans) {
      if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start) {
        throw new CliError(ExitCode.COULD_NOT_RUN, "invalid-span", `invalid removal span for ${file}`);
      }
      const start = utf8ByteOffsetToUtf16(content, span.start);
      const end = utf8ByteOffsetToUtf16(content, span.end);
      if (end <= start) {
        throw new CliError(ExitCode.COULD_NOT_RUN, "invalid-span", `empty removal span for ${file}`);
      }
      const lineStart = starts[lineIndexAt(starts, start)]!;
      const editStart = content.slice(lineStart, start).trim() === "" ? lineStart : start;
      let editEnd = end;
      // A span that already ends with a newline owns its whole line. Do not
      // skip the indentation that follows it: those spaces belong to the next
      // line, and widening the edit there turns a clean deletion into a
      // modified neighbour (out-of-scope deletion).
      if (editEnd === 0 || content[editEnd - 1] !== "\n") {
        while (editEnd < content.length && (content[editEnd] === " " || content[editEnd] === "\t")) {
          editEnd += 1;
        }
        if (content[editEnd] === "," || content[editEnd] === ";") editEnd += 1;
        const newline = content.indexOf("\n", editEnd);
        const lineEnd = newline === -1 ? content.length : newline;
        // A span that starts mid-line joins its prefix to the next line, so
        // consuming the newline would merge two lines. Only a span that owns
        // the start of its line may take the trailing newline.
        if (editStart === lineStart && content.slice(editEnd, lineEnd).trim() === "") {
          editEnd = newline === -1 ? content.length : newline + 1;
        }
      }
      edits.push({ start: editStart, end: editEnd });
    }
    edits.sort((left, right) => right.start - left.start || right.end - left.end);
    let previousStart = Number.POSITIVE_INFINITY;
    for (const edit of edits) {
      if (edit.end > previousStart) {
        throw new CliError(
          ExitCode.COULD_NOT_RUN,
          "overlapping-edits",
          `refusing to apply overlapping member removals in ${file}`,
        );
      }
      previousStart = edit.start;
    }
    let output = content;
    for (const edit of edits) {
      const removed = output.slice(edit.start, edit.end);
      lines += Math.max(1, (removed.match(/\n/g) ?? []).length);
      output = output.slice(0, edit.start) + output.slice(edit.end);
    }
    writeFileSync(path, output, "utf8");
    files.push(file);
  }
  return { lines, files };
}

function invalid(file: string, message: string): CliError {
  return new CliError(
    ExitCode.COULD_NOT_RUN,
    "invalid-edit",
    `${file}: ${message}; refusing to write the deletion batch`,
  );
}

/**
 * Splice one file's engine-planned edits into its exact bytes.
 *
 * The engine parsed the file, built every range from the AST, applied the
 * ranges, and required the result to parse. The host re-checks the byte
 * invariants it can see locally (bounds, ordering, UTF-8) and never rewrites a
 * range or guesses a comma.
 */
function applyFileEdits(file: FileEdits, original: Buffer): Buffer {
  if (original.length !== file.sourceBytes) {
    throw invalid(
      file.file,
      `source is ${original.length} bytes, analysis expected ${file.sourceBytes}`,
    );
  }
  if (!Array.isArray(file.edits)) throw invalid(file.file, "missing edits array");
  const chunks: Buffer[] = [];
  let cursor = 0;
  for (const edit of file.edits) {
    const { startByte, endByte, replacement } = edit;
    if (
      !Number.isInteger(startByte) ||
      !Number.isInteger(endByte) ||
      startByte < 0 ||
      endByte > original.length ||
      startByte >= endByte
    ) {
      throw invalid(file.file, `edit ${startByte}..${endByte} is out of bounds`);
    }
    if (startByte < cursor) {
      throw invalid(file.file, `edit ${startByte}..${endByte} overlaps an earlier edit`);
    }
    if (typeof replacement !== "string") {
      throw invalid(file.file, `edit ${startByte}..${endByte} has no replacement text`);
    }
    chunks.push(original.subarray(cursor, startByte), Buffer.from(replacement, "utf8"));
    cursor = endByte;
  }
  chunks.push(original.subarray(cursor));
  const edited = Buffer.concat(chunks);
  if (edited.length !== file.editedBytes) {
    throw invalid(
      file.file,
      `edited ${edited.length} bytes, analysis expected ${file.editedBytes}`,
    );
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(edited);
  } catch {
    throw invalid(file.file, "edited bytes are not valid UTF-8");
  }
  return edited;
}

interface PendingWrite {
  path: string;
  file: string;
  data: Buffer | null;
}

/**
 * Apply a verified deletion batch.
 *
 * The engine returns byte-exact, non-overlapping edits and a whole-file
 * decision for every affected file. This function validates the ranges, then
 * writes all files only after every file has been checked, so a bad edit can
 * never leave the tree half-patched.
 *
 * The post-edit parse check runs in the engine before it returns; the host has
 * no TypeScript parser dependency and replays the ranges the engine already
 * parsed and accepted.
 */
export async function applySymbols(
  root: string,
  snapshot: Snapshot,
  symbols: string[],
  options: ApplyOptions = {},
): Promise<number> {
  const wholeFiles = [...new Set(options.wholeFiles ?? [])].sort(compareText);
  const result = await requestEngine<EditsResult>("edits", {
    root,
    snapshot,
    symbols: [...new Set(symbols)].sort(compareText),
    wholeFiles,
  });
  if (!Array.isArray(result.files)) {
    throw new CliError(
      ExitCode.COULD_NOT_RUN,
      "invalid-edit-plan",
      "engine returned no file edits; refusing to write the deletion batch",
    );
  }
  const writes: PendingWrite[] = [];
  const seen = new Set<string>();
  let removed = 0;
  for (const file of [...result.files].sort((left, right) => compareText(left.file, right.file))) {
    if (seen.has(file.file)) {
      throw invalid(file.file, "engine returned more than one edit plan for the file");
    }
    seen.add(file.file);
    let path: string;
    try {
      path = resolveInside(root, file.file);
    } catch (error) {
      throw new CliError(
        ExitCode.COULD_NOT_RUN,
        "invalid-path",
        `refusing to edit a path outside the repository: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const original = readFileSync(path);
    if (original.length !== file.sourceBytes) {
      throw invalid(
        file.file,
        `source is ${original.length} bytes, analysis expected ${file.sourceBytes}`,
      );
    }
    if (!Number.isInteger(file.linesRemoved) || file.linesRemoved < 0) {
      throw invalid(file.file, "invalid linesRemoved count");
    }
    if (file.delete) {
      if (file.edits.length !== 0 || file.editedBytes !== 0) {
        throw invalid(file.file, "a whole-file deletion must not carry partial edits");
      }
      writes.push({ path, file: file.file, data: null });
    } else {
      writes.push({ path, file: file.file, data: applyFileEdits(file, original) });
    }
    removed += file.linesRemoved;
  }
  for (const write of writes) {
    if (write.data === null) rmSync(write.path);
    else writeFileSync(write.path, write.data);
  }
  return removed;
}

export function contentLineCount(content: string): number {
  if (content.length === 0) return 0;
  const lines = content.split("\n");
  return content.endsWith("\n") ? lines.length - 1 : lines.length;
}

export function lineAt(content: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < Math.min(offset, content.length); index += 1) if (content[index] === "\n") line += 1;
  return line;
}

export function writePatch(root: string, workingRoot: string, batchId: string): string {
  mkdirSync(join(root, ".shrike", "patches"), { recursive: true });
  const safeId = batchId.replace(/[^A-Za-z0-9_-]/g, "_");
  const relative = `.shrike/patches/${safeId}.patch`;
  writeFileSync(join(root, relative), execGitDiff(workingRoot));
  return relative;
}

export function execGitDiff(root: string): string {
  try {
    return execFileSync("git", ["diff", "--", ".", ":(exclude).shrike"], {
      cwd: root,
      encoding: "utf8",
    });
  } catch { return ""; }
}
