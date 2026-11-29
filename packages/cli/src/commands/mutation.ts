import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { booleanFlag, integerFlag, rejectUnknownFlags, stringFlag, type ParsedArgs } from "../args.ts";
import { loadConfig } from "../config.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { git, isDirty } from "../git.ts";
import { writeHuman, writeJson } from "../output.ts";
import { analyze } from "../session.ts";

export async function mutationCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "help", "changed", "all", "test", "timeout", "max-mutants",
    "unsafe", "include-public",
  ]);
  if (args.positionals.length > 0) {
    throw new UsageError(`unexpected argument: ${args.positionals[0]}`);
  }
  if (booleanFlag(args, "changed") && booleanFlag(args, "all")) {
    throw new UsageError("--changed and --all cannot be combined");
  }
  if (isDirty(root)) {
    throw new UsageError("mutation requires a clean working tree");
  }
  const config = await loadConfig(root);
  const snapshot = await analyze(root, config);
  const sourceFiles = snapshot.files
    .map((file) => file.path)
    .filter((path) => /\.(?:[cm]?[jt]sx?)$/.test(path))
    .sort();
  const files = booleanFlag(args, "all")
    ? sourceFiles
    : changedFiles(root).filter((path) => sourceFiles.includes(path));
  const publicFiles = new Set(
    snapshot.files.filter((file) => file.publicApi).map((file) => file.path),
  );
  if (files.length === 0) {
    if (booleanFlag(args, "json")) {
      writeJson({
        schemaVersion: "1.0",
        kind: "mutation",
        target: "0 files",
        inputHash: "sha256:" + "0".repeat(64),
        testCommand: "",
        mutants: [],
        summary: { total: 0, killed: 0, survived: 0, timeout: 0, skipped: 0, error: 0, scoreBasisPoints: 0 },
        diagnostics: [{ code: "no-targets", message: "no changed source files; pass --all" }],
      });
    } else {
      writeHuman("no changed source files; pass --all");
    }
    return ExitCode.OK;
  }
  const testCommand = stringFlag(args, "test") ?? detectTestCommand(root, config);
  if (!testCommand) {
    throw new UsageError("no test command found; pass --test \"<command>\"");
  }
  const timeout = integerFlag(args, "timeout") ?? 120_000;
  const maxMutants = integerFlag(args, "max-mutants") ?? 200;
  const { runMutation } = await import("@shrike/mutation");
  const report = await runMutation(root, files, {
    testCommand,
    timeoutMs: timeout,
    maxMutants,
    includePublic: booleanFlag(args, "include-public"),
    unsafe: booleanFlag(args, "unsafe"),
    publicFiles,
  });
  if (booleanFlag(args, "json")) writeJson(report);
  else {
    writeHuman(
      `${report.summary.total} mutant(s): ${report.summary.killed} killed, ` +
        `${report.summary.survived} survived, ${report.summary.timeout} timeout, ` +
        `${report.summary.error} error (score ${(report.summary.scoreBasisPoints / 100).toFixed(2)}%)`,
    );
    for (const mutant of report.mutants.filter((item) => item.status === "survived")) {
      writeHuman(`  survived  ${mutant.file}:${mutant.span.line}  ${mutant.mutator}  ${mutant.original} -> ${mutant.replacement}`);
    }
    for (const diagnostic of report.diagnostics) {
      writeHuman(`note: ${diagnostic.code}: ${diagnostic.message}`);
    }
  }
  return report.diagnostics.some((diagnostic) => diagnostic.code.startsWith("baseline"))
    ? ExitCode.COULD_NOT_RUN
    : ExitCode.OK;
}

function changedFiles(root: string): string[] {
  const output = git(root, ["status", "--porcelain"], true);
  const files: string[] = [];
  for (const line of output.split("\n")) {
    if (line.trim().length === 0) continue;
    const path = line.slice(3).trim();
    if (path.startsWith(".shrike/")) continue;
    if (/\.(?:[cm]?[jt]sx?)$/.test(path) && existsSync(join(root, path))) files.push(path);
  }
  return [...new Set(files)].sort();
}

function detectTestCommand(
  root: string,
  config: Awaited<ReturnType<typeof loadConfig>>,
): string | null {
  for (const check of config.checks) {
    if (check.name === "test" || /\btest\b/.test(check.command)) return check.command;
  }
  const packagePath = join(root, "package.json");
  if (!existsSync(packagePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(packagePath, "utf8")) as {
      scripts?: Record<string, string>;
    };
    if (parsed.scripts?.test) return parsed.scripts.test;
  } catch {
    return null;
  }
  return null;
}
