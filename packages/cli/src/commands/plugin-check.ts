import { booleanFlag, rejectUnknownFlags, type ParsedArgs } from "../args.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { writeHuman, writeJson } from "../output.ts";
import { checkPlugin } from "@shrike/plugins";

/**
 * Validate a plugin manifest without importing its entry module.
 *
 * Plugin adapters are host-side only; the engine never loads them. Checking a
 * manifest is therefore safe even when the checkout is untrusted.
 */
export async function pluginCheckCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["json", "help"]);
  const target = args.positionals[0];
  if (!target) throw new UsageError("plugin-check requires a manifest path");
  if (args.positionals.length > 1) {
    throw new UsageError(`unexpected argument: ${args.positionals[1]}`);
  }
  const result = await checkPlugin(root, target);
  if (booleanFlag(args, "json")) {
    writeJson(result);
  } else if (result.valid && result.manifest) {
    writeHuman(
      `OK ${result.manifest.name}@${result.manifest.version} ` +
        `(${result.manifest.capabilities.join(", ")})`,
    );
  } else {
    for (const diagnostic of result.diagnostics) {
      writeHuman(`${diagnostic.code}: ${diagnostic.message}${diagnostic.path ? ` [${diagnostic.path}]` : ""}`);
    }
  }
  return result.valid ? ExitCode.OK : ExitCode.FINDINGS;
}
