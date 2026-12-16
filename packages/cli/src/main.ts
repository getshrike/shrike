#!/usr/bin/env node
import { booleanFlag, commandBooleanFlags, parseArgs } from "./args.ts";
import { repoRoot } from "./config.ts";
import { CliError, ExitCode, isCliError, UsageError } from "./errors.ts";
import { writeJsonError, writeStderr } from "./output.ts";
import { printCiHelp, printCleanupHelp, printCommandHelp, printHelp, printInstallHelp } from "./render.ts";
import { commandRow } from "./commands/spec.ts";

async function main(argv: string[]): Promise<number> {
  let command = argv[0];
  let commandArgs = argv.slice(1);
  if (command === "--version" || command === "-v") {
    command = "version";
    commandArgs = argv.slice(1);
  }
  if (!command) {
    const { shouldUseTui } = await import("./tui/gate.ts");
    if (shouldUseTui({
      stdoutIsTTY: Boolean(process.stdout.isTTY),
      stdinIsTTY: Boolean(process.stdin.isTTY),
      env: process.env,
      columns: process.stdout.columns,
      rows: process.stdout.rows,
    })) {
      const { reportCommand } = await import("./commands/report.ts");
      return reportCommand(repoRoot(), parseArgs([]), { interactive: true });
    }
  }
  if (!command || command === "--help" || command === "-h") {
    printHelp();
    return ExitCode.OK;
  }
  if (command === "help") {
    const topic = argv[1];
    const topicRow = topic ? commandRow(topic) : undefined;
    if (!topic) {
      printHelp();
      return ExitCode.OK;
    }
    if (!topicRow) throw new UsageError(`unknown command: ${topic}`);
    if (topicRow[3] === "clean") printCleanupHelp();
    else if (topicRow[3] === "install") printInstallHelp();
    else if (topicRow[3] === "ci") printCiHelp();
    else printCommandHelp(topic);
    return ExitCode.OK;
  }
  const row = commandRow(command);
  const args = parseArgs(commandArgs, commandBooleanFlags(command));
  if (booleanFlag(args, "help")) {
    if (row?.[3] === "clean") printCleanupHelp();
    else if (row?.[3] === "install") printInstallHelp();
    else if (row?.[3] === "ci") printCiHelp();
    else if (!printCommandHelp(command)) printHelp();
    return ExitCode.OK;
  }
  const root = repoRoot();
  if (!row) throw new UsageError(`unknown command: ${command}`);
  return row[2](root, args);
}
main(process.argv.slice(2))
  // Set the code instead of calling process.exit(): exiting immediately can
  // truncate large JSON documents still draining to a pipe.
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const cliError = isCliError(error) ? error : new CliError(ExitCode.COULD_NOT_RUN, "internal", error instanceof Error ? error.message : String(error));
    writeStderr(`shrike: ${cliError.message}`);
    if (process.argv.includes("--json")) writeJsonError({ code: cliError.code, message: cliError.message, exitCode: cliError.exitCode, details: cliError.details });
    process.exitCode = cliError.exitCode;
  });
