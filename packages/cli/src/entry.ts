import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Resolve the CLI entry point for a child process.
 *
 * The published CLI is one bundle at `dist/main.js`; running from source has
 * `src/main.ts`. Both the MCP server and the agent hook spawn the CLI, so the
 * lookup lives here instead of in each command.
 */
export function cliEntry(dirname: string): string {
  const bundled = join(dirname, "main.js");
  return existsSync(bundled) ? bundled : join(dirname, "..", "main.ts");
}
