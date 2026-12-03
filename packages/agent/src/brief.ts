/**
 * Bounded, untrusted-content cleanup briefs. Sanitization and build live in
 * `brief/`.
 */
export { DEFAULT_MAX_BYTES, DEFAULT_MAX_ITEMS, sanitizePath, sanitizeText } from "./brief/sanitize.ts";
export { buildCleanupBrief } from "./brief/build.ts";
