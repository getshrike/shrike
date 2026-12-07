/**
 * Pull the executable script out of a framework component before parsing.
 *
 * A script tag's name ends at whitespace, `/`, or `>`. The closing tag may
 * carry whitespace or attributes before `>` (`</script >`, `</script foo>`);
 * HTML parsers still close the script there, and Vue and Svelte components
 * rely on that. A longer name such as `<script-x>` or `</scriptx>` is a
 * different tag and stays script text.
 */
export function scriptText(path: string, text: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".astro")) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (match?.[1] !== undefined) return match[1];
  }
  if (lower.endsWith(".vue") || lower.endsWith(".svelte") || lower.endsWith(".astro")) {
    return [...text.matchAll(/<script(?=[\s/>])[^>]*>([\s\S]*?)<\/script(?=[\s/>])[^>]*>/gi)]
      .map((match) => match[1] ?? "")
      .join("\n");
  }
  return text;
}
