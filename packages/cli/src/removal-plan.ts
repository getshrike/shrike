/**
 * One removal planner for every exact-span cleanup action.
 *
 * Engine spans are UTF-8 byte offsets; JavaScript strings are UTF-16. A single
 * byte→UTF-16 bridge keeps shape checks and slicing correct for non-ASCII
 * sources. Line planning has one clamp for every action as well.
 */
import { utf8ByteLength, utf8ByteOffsetToUtf16 } from "@shrike/protocol";
import type { PlannedSpan } from "@shrike/verifier";

import type { Snapshot } from "./cli-types.ts";

export interface SpanLike {
  file: string;
  startLine: number;
  endLine: number;
  partialStart?: boolean;
  partialEnd?: boolean;
}

/** Convert an engine UTF-8 byte span into JavaScript UTF-16 indices. */
export function byteSpanToUtf16(
  content: string,
  start: number,
  end: number,
): { start: number; end: number } {
  return {
    start: utf8ByteOffsetToUtf16(content, start),
    end: utf8ByteOffsetToUtf16(content, end),
  };
}

/** Fail closed on stale, negative, inverted or out-of-file byte spans. */
export function validByteSpan(content: string, start: number, end: number): boolean {
  return Number.isInteger(start) && Number.isInteger(end)
    && start >= 0 && end > start && end <= utf8ByteLength(content);
}

/** Read exactly the bytes the engine marked for removal. */
export function spanText(content: string, start: number, end: number): string {
  const utf16 = byteSpanToUtf16(content, start, end);
  return content.slice(utf16.start, utf16.end);
}

/** Clamp a removal's lines to the file record in the snapshot. */
export function plannedSpans(
  removals: readonly SpanLike[],
  snapshot: Snapshot,
): PlannedSpan[] {
  const byFile = new Map(snapshot.files.map((file) => [file.path, file]));
  return removals.map((removal) => {
    const lines = byFile.get(removal.file)?.lines ?? removal.endLine;
    return {
      file: removal.file,
      startLine: Math.max(1, removal.startLine),
      endLine: Math.max(1, Math.min(lines, removal.endLine)),
      ...(removal.partialStart === undefined ? {} : { partialStart: removal.partialStart }),
      ...(removal.partialEnd === undefined ? {} : { partialEnd: removal.partialEnd }),
    };
  });
}
