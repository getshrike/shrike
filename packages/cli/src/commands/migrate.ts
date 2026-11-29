import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { booleanFlag, rejectUnknownFlags, type ParsedArgs } from "../args.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { writeHuman, writeJson } from "../output.ts";
import { diffConfig, migrate, renderConfig } from "@shrike/migrate";

/**
 * `shrike migrate` reads other tools' configs and proposes a Shrike config.
 *
 * It never writes without `--write`, and it prints every unmapped setting as a
 * note so migration cannot silently change behavior.
 */
export async function migrateCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["write", "force", "json", "help"]);
  const result = migrate(root);
  if (result.sources.length === 0) {
    throw new UsageError(
      "no supported configs found (knip, fallow, jscpd, ts-prune, depcheck, unimported)",
    );
  }
  const path = join(root, "shrike.config.ts");
  const existing = existsSync(path) ? readFileSync(path, "utf8") : null;
  const generated = renderConfig(result.config);
  const diff = diffConfig(existing, generated);
  const wrote = booleanFlag(args, "write");
  if (wrote) {
    if (existing !== null && !booleanFlag(args, "force")) {
      throw new UsageError("shrike.config.ts already exists; pass --force to replace it");
    }
    writeFileSync(path, generated);
  }
  if (booleanFlag(args, "json")) {
    writeJson({
      sources: result.sources,
      config: result.config,
      notes: result.notes,
      diff,
      wrote,
    });
  } else if (wrote) {
    writeHuman(`Wrote shrike.config.ts from ${result.sources.length} source(s).`);
    for (const note of result.notes) writeHuman(`note: ${note}`);
  } else if (diff.length === 0) {
    writeHuman("shrike.config.ts is already up to date.");
  } else {
    writeHuman(diff);
    writeHuman("Run `shrike migrate --write` to apply.");
    for (const note of result.notes) writeHuman(`note: ${note}`);
  }
  return ExitCode.OK;
}
