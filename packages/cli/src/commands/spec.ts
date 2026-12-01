/**
 * One registry per CLI command: help summary, flag arity, engine mapping, and
 * lazy handler. Dispatch, help, argument parsing, and the command-contract
 * test all read this table, so none of them can drift from the others.
 *
 * Rows are tuples rather than object literals: the command data is large and
 * this file is bundled into every CLI invocation.
 */
import type { ParsedArgs } from "../args.ts";

export type CommandRow = readonly [
  name: string,
  summary: string,
  run: (root: string, args: ParsedArgs) => number | Promise<number>,
  help?: "clean" | "install" | "ci",
  valueFlags?: readonly string[],
  engine?: readonly string[],
];

export const COMMAND_SPECS: readonly CommandRow[] = [
  ["version", "Version and protocol", async (_r, a) => (await import("./basic.ts")).versionCommand(a), undefined, undefined, ["version"]],
  ["init", "Create shrike.config.ts and ignore .shrike/", async (r, a) => (await import("./basic.ts")).initCommand(r, a)],
  ["scan", "Current-state dead-code evidence", async (r, a) => (await import("./scan.ts")).scanCommand(r, a), undefined, undefined, ["scan"]],
  ["deps", "Unused and unlisted deps", async (r, a) => (await import("./scan.ts")).depsCommand(r, a)],
  ["delta", "Whole-graph PR orphan delta", async (r, a) => (await import("./basic.ts")).deltaCommand(r, a), undefined, undefined, ["delta"]],
  ["guard", "Guard-and-Go and boundary findings", async (r, a) => (await import("./guard.ts")).guardCommand(r, a), undefined, undefined, ["guard"]],
  ["session", "Bounded post-agent cleanup brief", async (r, a) => (await import("./session.ts")).sessionCommand(r, a)],
  ["plan", "Deletion batches and blast radius", async (r, a) => (await import("./basic.ts")).planCommand(r, a), undefined, undefined, ["plan"]],
  ["prune", "Apply and verify batches (branch only)", async (r, a) => (await import("./prune.ts")).pruneCommand(r, a)],
  ["clean", "Apply and verify batches (branch only)", async (r, a) => (await import("./clean.ts")).cleanCommand(r, a), "clean"],
  ["install", "Write the agent skill and optional hook", async (r, a) => (await import("./install.ts")).installCommand(r, a), "install"],
  ["ci", "Write advisory GitHub Actions workflow", async (r, a) => (await import("./ci.ts")).ciCommand(r, a), "ci"],
  ["report", "Dead-weight report (no command starts TUI)", async (r, a) => (await import("./report.ts")).reportCommand(r, a)],
  ["viz", "Write a self-contained HTML report", async (r, a) => (await import("./viz.ts")).vizCommand(r, a)],
  ["plugin-check", "Validate a plugin manifest without running it", async (r, a) => (await import("./plugin-check.ts")).pluginCheckCommand(r, a)],
  ["migrate", "Read third-party config formats", async (r, a) => (await import("./migrate.ts")).migrateCommand(r, a)],
  ["badge", "Write an SVG dead-weight badge", async (r, a) => (await import("./badge.ts")).badgeCommand(r, a)],
  ["dashboard", "Write a static HTML dashboard", async (r, a) => (await import("./dashboard.ts")).dashboardCommand(r, a)],
  ["lsp", "Language Server Protocol over stdio", async (r, a) => (await import("./lsp.ts")).lspCommand(r, a)],
  ["verify", "Re-check a plan/receipt", async (r, a) => (await import("./verify.ts")).verifyCommand(r, a)],
  ["receipt", "Show receipts and cleanup velocity", async (r, a) => (await import("./basic.ts")).receiptCommand(r, a)],
  ["recover", "Restore files after a failed revert", async (r, a) => (await import("./basic.ts")).recoverCommand(r, a)],
  ["proof", "Witness path or proof trace", async (r, a) => (await import("./basic.ts")).proofCommand(r, a), undefined, undefined, ["proof"]],
  ["why", "Human proof for one symbol", async (r, a) => (await import("./why.ts")).whyCommand(r, a), undefined, undefined, ["proof"]],
  ["explain", "Evidence and verification plan for a candidate", async (r, a) => (await import("./explain.ts")).explainCommand(r, a)],
  ["baseline", "Save or prune a cleanup baseline", async (r, a) => (await import("./baseline.ts")).baselineCommand(r, a)],
  ["suppressions", "List suppression comments and stale entries", async (r, a) => (await import("./suppressions.ts")).suppressionsCommand(r, a)],
  ["dupes", "Clone groups and duplicated percent", async (r, a) => (await import("./analysis.ts")).dupesCommand(r, a), undefined, undefined, ["dupes"]],
  ["health", "Complexity and CRAP metrics", async (r, a) => (await import("./analysis.ts")).healthCommand(r, a), undefined, undefined, ["health"]],
  ["arch", "Cycles and zone-boundary violations", async (r, a) => (await import("./analysis.ts")).archCommand(r, a), undefined, undefined, ["arch"]],
  ["flags", "Feature-flag reads and retirement evidence", async (r, a) => (await import("./analysis.ts")).flagsCommand(r, a), undefined, undefined, ["flags"]],
  ["style", "Unused CSS classes and references", async (r, a) => (await import("./analysis.ts")).styleCommand(r, a), undefined, undefined, ["style"]],
  ["security", "Source-to-sink candidates and blind spots", async (r, a) => (await import("./analysis.ts")).securityCommand(r, a), undefined, undefined, ["security"]],
  ["coverage", "Normalize coverage and join to symbols", async (r, a) => (await import("./coverage.ts")).coverageCommand(r, a), undefined, ["tests", "write"]],
  ["type-aware", "Confirm candidates with TypeScript checker", async (r, a) => (await import("./type-aware.ts")).typeAwareCommand(r, a)],
  ["similar", "Opt-in semantic similarity candidates", async (r, a) => (await import("./similar.ts")).similarCommand(r, a)],
  ["mutation", "Opt-in mutation testing", async (r, a) => (await import("./mutation.ts")).mutationCommand(r, a)],
  ["evidence", "Join build-graph evidence", async (r, a) => (await import("./basic.ts")).evidenceCommand(r, a), undefined, undefined, ["join-build", "augment-build"]],
  ["hook", "Install or remove agent hooks", async (r, a) => (await import("./hook.ts")).hookCommand(r, a)],
  ["mcp", "MCP server over stdio", async (r, a) => (await import("./mcp.ts")).mcpCommand(r, a)],
  ["cache", "Cache maintenance", async (r, a) => (await import("./basic.ts")).cacheCommand(r, a)],
];

const byName = new Map(COMMAND_SPECS.map((row) => [row[0], row]));

export function commandRow(name: string): CommandRow | undefined {
  return byName.get(name);
}

export function commandNames(): string[] {
  return COMMAND_SPECS.map((row) => row[0]);
}

export function valueFlagsFor(name: string): readonly string[] {
  return commandRow(name)?.[4] ?? [];
}
