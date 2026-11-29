#!/usr/bin/env node
import { booleanFlag, commandBooleanFlags, parseArgs } from "./args.ts";
import { repoRoot } from "./config.ts";
import { CliError, ExitCode, isCliError, UsageError } from "./errors.ts";
import { writeJson, writeJsonError, writeStderr } from "./output.ts";
import { printCiHelp, printCleanupHelp, printHelp, printInstallHelp } from "./render.ts";

async function main(argv: string[]): Promise<number> {
  const command = argv[0];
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
  if (!command || command === "--help" || command === "-h" || command === "help") {
    printHelp();
    return ExitCode.OK;
  }
  const args = parseArgs(argv.slice(1), commandBooleanFlags(command));
  if (booleanFlag(args, "help")) {
    if (command === "clean") printCleanupHelp();
    else if (command === "install") printInstallHelp();
    else if (command === "ci") printCiHelp();
    else printHelp();
    return ExitCode.OK;
  }
  const root = repoRoot();
  // Load only the command being run. A scan used to pay for the verifier,
  // receipts, agent, and MCP modules even though it needs none of them.
  switch (command) {
    case "version": {
      const { versionCommand } = await import("./commands/basic.ts");
      return versionCommand(args);
    }
    case "init": {
      const { initCommand } = await import("./commands/basic.ts");
      return initCommand(root, args);
    }
    case "scan": {
      const { scanCommand } = await import("./commands/scan.ts");
      return scanCommand(root, args);
    }
    case "deps": {
      const { depsCommand } = await import("./commands/scan.ts");
      return depsCommand(root, args);
    }
    case "delta": {
      const { deltaCommand } = await import("./commands/basic.ts");
      return deltaCommand(root, args);
    }
    case "guard": {
      const { guardCommand } = await import("./commands/guard.ts");
      return guardCommand(root, args);
    }
    case "session": {
      const { sessionCommand } = await import("./commands/session.ts");
      return sessionCommand(root, args);
    }
    case "plan": {
      const { planCommand } = await import("./commands/basic.ts");
      return planCommand(root, args);
    }
    case "prune": {
      const { pruneCommand } = await import("./commands/prune.ts");
      return pruneCommand(root, args);
    }
    case "clean": {
      const { cleanCommand } = await import("./commands/clean.ts");
      return cleanCommand(root, args);
    }
    case "install": {
      const { installCommand } = await import("./commands/install.ts");
      return installCommand(root, args);
    }
    case "ci": {
      const { ciCommand } = await import("./commands/ci.ts");
      return ciCommand(root, args);
    }
    case "report": {
      const { reportCommand } = await import("./commands/report.ts");
      return reportCommand(root, args);
    }
    case "viz": {
      const { vizCommand } = await import("./commands/viz.ts");
      return vizCommand(root, args);
    }
    case "plugin-check": {
      const { pluginCheckCommand } = await import("./commands/plugin-check.ts");
      return pluginCheckCommand(root, args);
    }
    case "migrate": {
      const { migrateCommand } = await import("./commands/migrate.ts");
      return migrateCommand(root, args);
    }
    case "badge": {
      const { badgeCommand } = await import("./commands/badge.ts");
      return badgeCommand(root, args);
    }
    case "dashboard": {
      const { dashboardCommand } = await import("./commands/dashboard.ts");
      return dashboardCommand(root, args);
    }
    case "lsp": {
      const { lspCommand } = await import("./commands/lsp.ts");
      return lspCommand(root, args);
    }
    case "verify": {
      const { verifyCommand } = await import("./commands/verify.ts");
      return verifyCommand(root, args);
    }
    case "receipt": {
      const { receiptCommand } = await import("./commands/basic.ts");
      return receiptCommand(root, args);
    }
    case "recover": {
      const { recoverCommand } = await import("./commands/basic.ts");
      return recoverCommand(root, args);
    }
    case "proof": {
      const { proofCommand } = await import("./commands/basic.ts");
      return proofCommand(root, args);
    }
    case "why": {
      const { whyCommand } = await import("./commands/why.ts");
      return whyCommand(root, args);
    }
    case "explain": {
      const { explainCommand } = await import("./commands/explain.ts");
      return explainCommand(root, args);
    }
    case "baseline": {
      const { baselineCommand } = await import("./commands/baseline.ts");
      return baselineCommand(root, args);
    }
    case "suppressions": {
      const { suppressionsCommand } = await import("./commands/suppressions.ts");
      return suppressionsCommand(root, args);
    }
    case "dupes": {
      const { dupesCommand } = await import("./commands/analysis.ts");
      return dupesCommand(root, args);
    }
    case "health": {
      const { healthCommand } = await import("./commands/analysis.ts");
      return healthCommand(root, args);
    }
    case "arch": {
      const { archCommand } = await import("./commands/analysis.ts");
      return archCommand(root, args);
    }
    case "flags": {
      const { flagsCommand } = await import("./commands/analysis.ts");
      return flagsCommand(root, args);
    }
    case "style": {
      const { styleCommand } = await import("./commands/analysis.ts");
      return styleCommand(root, args);
    }
    case "security": {
      const { securityCommand } = await import("./commands/analysis.ts");
      return securityCommand(root, args);
    }
    case "coverage": {
      const { coverageCommand } = await import("./commands/coverage.ts");
      return coverageCommand(root, args);
    }
    case "type-aware": {
      const { typeAwareCommand } = await import("./commands/type-aware.ts");
      return typeAwareCommand(root, args);
    }
    case "similar": {
      const { similarCommand } = await import("./commands/similar.ts");
      return similarCommand(root, args);
    }
    case "mutation": {
      const { mutationCommand } = await import("./commands/mutation.ts");
      return mutationCommand(root, args);
    }
    case "evidence": {
      const { evidenceCommand } = await import("./commands/basic.ts");
      return evidenceCommand(root, args);
    }
    case "hook": {
      const { hookCommand } = await import("./commands/hook.ts");
      return hookCommand(root, args);
    }
    case "mcp": {
      const { mcpCommand } = await import("./commands/mcp.ts");
      return mcpCommand(root, args);
    }
    case "cache": {
      const { cacheCommand } = await import("./commands/basic.ts");
      return cacheCommand(root, args);
    }
    default: throw new UsageError(`unknown command: ${command}`);
  }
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
