/**
 * Offset conversions between the engine's UTF-8 byte spans and the UTF-16
 * code-unit indices JavaScript strings and the TypeScript/LSP APIs use.
 *
 * Rust reports `Span.start` / `Span.end` as UTF-8 byte offsets. Slicing a JS
 * string with those numbers corrupts every span that follows a non-ASCII
 * character (emoji, CJK, accented text), so every host consumer translates
 * through these helpers.
 */

/** Number of UTF-8 bytes a JavaScript string occupies. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const codePoint = text.codePointAt(index) ?? 0;
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (codePoint > 0xffff) index += 1;
  }
  return bytes;
}

/**
 * Convert a UTF-8 byte offset into a UTF-16 code-unit index.
 *
 * Offsets at or beyond the end of the text clamp to `text.length`; negative or
 * non-integer inputs clamp to 0 so a malformed engine span can never slice an
 * arbitrary suffix.
 */
export function utf8ByteOffsetToUtf16(text: string, byteOffset: number): number {
  if (!Number.isInteger(byteOffset) || byteOffset <= 0) return 0;
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes >= byteOffset) return index;
    const codePoint = text.codePointAt(index) ?? 0;
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (codePoint > 0xffff) index += 1;
  }
  return text.length;
}

export interface LineColumn {
  /** Zero-based line, matching the Language Service and LSP. */
  line: number;
  /** Zero-based UTF-16 code unit within the line. */
  character: number;
}

/**
 * Convert a UTF-8 byte offset into a zero-based LSP `(line, character)`.
 *
 * Line breaks are counted on `\n`; a `\r\n` pair leaves `character` pointing
 * at the `\r` when the offset lands before it, which is what LSP expects.
 */
export function utf8ByteOffsetToLineCol(text: string, byteOffset: number): LineColumn {
  const index = utf8ByteOffsetToUtf16(text, byteOffset);
  let line = 0;
  let lineStart = 0;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (text[cursor] === "\n") {
      line += 1;
      lineStart = cursor + 1;
    }
  }
  return { line, character: index - lineStart };
}

/** Convert a zero-based LSP `(line, character)` into a UTF-16 string index. */
export function lineColToUtf16(text: string, line: number, character: number): number {
  if (!Number.isInteger(line) || line < 0) return 0;
  let cursor = 0;
  for (let current = 0; current < line; current += 1) {
    const newline = text.indexOf("\n", cursor);
    if (newline === -1) return text.length;
    cursor = newline + 1;
  }
  const newline = text.indexOf("\n", cursor);
  const lineEnd = newline === -1 ? text.length : newline;
  return Math.min(lineEnd, cursor + Math.max(0, character));
}
