import type { ParsedArgs } from "../args.ts";
import { ExitCode } from "../errors.ts";

/**
 * Run the Language Server Protocol server over stdio. The long-lived server
 * lifecycle lives here, not in the command dispatcher.
 */
export async function lspCommand(root: string, _args: ParsedArgs): Promise<number> {
  const { startLspServer } = await import("@shrike/lsp");
  let engine: string | undefined;
  try {
    const { findEngine } = await import("../engine.ts");
    engine = findEngine();
  } catch {
    // Without a usable engine the server falls back to invoking the CLI.
  }
  const server = startLspServer({
    root,
    cli: process.argv[1] ?? "shrike",
    ...(engine ? { engine } : {}),
  });
  const stop = (): void => {
    server.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await server.done;
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  return ExitCode.OK;
}
