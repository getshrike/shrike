/**
 * Pull the executable script out of a framework component before parsing.
 *
 * The closing tag may carry whitespace or attributes before `>` (`</script >`,
 * `</script foo>`); HTML parsers still close the script there, and Vue and
 * Svelte components rely on that.
 */
export function scriptText(path: string, text: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".astro")) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (match?.[1] !== undefined) return match[1];
  }
  if (lower.endsWith(".vue") || lower.endsWith(".svelte") || lower.endsWith(".astro")) {
    return [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script[^>]*>/gi)]
      .map((match) => match[1] ?? "")
      .join("\n");
  }
  return text;
}
