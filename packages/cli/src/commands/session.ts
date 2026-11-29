import { createHash } from "node:crypto";

import { booleanFlag, integerFlag, rejectUnknownFlags, stringFlag, type ParsedArgs } from "../args.ts";
import { cacheDirectory, engineConfig, loadConfig } from "../config.ts";
import { analyzeDependencies } from "../dependencies.ts";
import { requestEngine } from "../engine.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { git } from "../git.ts";
import { writeHuman, writeJson } from "../output.ts";
import { analyzePair } from "../session.ts";
import type { DuplicationReport, GuardFinding, GuardReport, Snapshot } from "../cli-types.ts";
import { compareText } from "../report/format.ts";

interface SessionBrief {
  schemaVersion: "1.0";
  id: string;
  base: { ref: string | null; commit: string };
  head: { commit: string; dirty: boolean };
  changedFiles: string[];
  newlyDead: Array<{
    symbol: string;
    file: string;
    kind: string;
    startLine: number;
    endLine: number;
    lines: number;
  }>;
  guardFindings: GuardFinding[];
  duplicates: DuplicationReport["cloneGroups"];
  dependencies: Array<{ package: string; file: string; name: string; kind: string; version: string }>;
  verificationCommand: string;
  truncated: boolean;
}

function changedFiles(root: string, baseCommit: string): string[] {
  const tracked = git(root, ["diff", "--name-only", baseCommit], true)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(".shrike/"));
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"], true)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(".shrike/"));
  return [...new Set([...tracked, ...untracked])].sort();
}

function symbolSpans(snapshot: Snapshot): Map<string, { startLine: number; endLine: number }> {
  const spans = new Map<string, { startLine: number; endLine: number }>();
  for (const symbol of snapshot.symbols) {
    const startLine = Math.max(1, symbol.span.line);
    const endLine = Math.max(startLine, symbol.span.endLine ?? startLine + symbol.lines - 1);
    spans.set(symbol.key, { startLine, endLine });
  }
  return spans;
}

function briefId(
  baseCommit: string,
  headCommit: string,
  symbols: readonly string[],
  guards: readonly GuardFinding[],
): string {
  const hash = createHash("sha256");
  hash.update(baseCommit);
  hash.update("\0");
  hash.update(headCommit);
  for (const symbol of [...symbols].sort()) {
    hash.update("\0");
    hash.update(symbol);
  }
  for (const guard of guards) {
    hash.update("\0");
    hash.update(`${guard.file}:${guard.span.line}:${guard.details.symbol}`);
  }
  return `brief:${hash.digest("hex").slice(0, 16)}`;
}

/**
 * `shrike session brief --base <ref>` is the bounded post-agent cleanup brief.
 *
 * It joins the delta, Guard-and-Go findings, duplicate groups introduced in the
 * session, and unused dependencies declared in changed manifests. The brief is
 * content-addressed by the session base and head; it contains no timestamps,
 * model names, or source text.
 */
export async function sessionCommand(root: string, args: ParsedArgs): Promise<number> {
  const action = args.positionals[0];
  if (action !== "brief") {
    throw new UsageError("usage: shrike session brief --base <ref> [--json]");
  }
  rejectUnknownFlags(args, ["json", "help", "base", "allow-dirty", "max-items"]);
  const config = await loadConfig(root);
  const pair = await analyzePair(root, args, { extraFlags: ["max-items"] });
  try {
    const files = changedFiles(root, pair.baseCommit);
    const fileSet = new Set(files);
    const spans = symbolSpans(pair.head);
    const guard = await requestEngine<GuardReport>("guard", {
      baseRoot: pair.baseDirectory,
      headRoot: root,
      baseSnapshot: pair.base,
      headSnapshot: pair.head,
    });

    const duplicates = await requestEngine<DuplicationReport>("dupes", {
      root,
      config: (await import("../config.ts")).engineConfig(config),
      cacheDir: (await import("../config.ts")).cacheDirectory(root, config),
      options: {
        mode: config.analysis.duplication.mode,
        near: config.analysis.duplication.near,
        minLines: config.analysis.duplication.minLines,
        minTokens: config.analysis.duplication.minTokens,
        maxGroups: config.analysis.duplication.maxGroups,
      },
    });
    const introducedGroups = duplicates.cloneGroups
      .filter((group) => group.instances.some((instance) => fileSet.has(instance.file)))
      .sort((left, right) => compareText(left.id, right.id));

    const dependencyReport = analyzeDependencies(root, pair.head, config.ignoreDependencies);
    const dependencies = dependencyReport.packages
      .flatMap((pkg) => {
        const manifest = pkg.directory === "" ? "package.json" : `${pkg.directory}/package.json`;
        if (!fileSet.has(manifest)) return [];
        return pkg.unused.map((dependency) => ({
          package: pkg.name,
          file: manifest,
          name: dependency.name,
          kind: dependency.kind,
          version: dependency.version,
        }));
      })
      .sort((left, right) =>
        compareText(left.file, right.file) ||
        compareText(left.name, right.name) ||
        compareText(left.kind, right.kind));

    const deadSymbols = new Set(pair.delta.newlyDead.map((item) => item.symbol));
    const unusedFiles = new Set(pair.head.unusedFiles ?? []);
    const currentDeadFiles = [...fileSet]
      .filter((file) => unusedFiles.has(file))
      .filter((file) => !deadSymbols.has(`${file}#__module__`));
    const deadFiles = [...new Set([...pair.delta.newlyDeadFiles, ...currentDeadFiles])]
      .filter((file) => !deadSymbols.has(`${file}#__module__`))
      .map((file) => {
        const record = pair.head.files.find((candidate) => candidate.path === file);
        const lines = Math.max(1, record?.lines ?? 1);
        return {
          symbol: `${file}#__module__`,
          file,
          kind: "file",
          startLine: 1,
          endLine: lines,
          lines,
        };
      });
    // A file the agent just created has no base counterpart, so the delta
    // cannot name it. Current-state candidates inside changed files complete
    // the session view and match what `clean --session` will plan.
    const currentDeadSymbols = (pair.head.candidates ?? [])
      .filter((key) => {
        const hash = key.indexOf("#");
        if (hash < 0) return false;
        const file = key.slice(0, hash);
        return fileSet.has(file);
      })
      .filter((key) => !deadSymbols.has(key))
      .map((key) => {
        const span = spans.get(key);
        const file = key.slice(0, key.indexOf("#"));
        return {
          symbol: key,
          file,
          kind: "symbol",
          startLine: span?.startLine ?? 1,
          endLine: span?.endLine ?? 1,
          lines: Math.max(1, (span?.endLine ?? 1) - (span?.startLine ?? 1) + 1),
        };
      });
    const newlyDead = [
      ...pair.delta.newlyDead.map((item) => {
        const span = spans.get(item.symbol);
        return {
          symbol: item.symbol,
          file: item.file,
          kind: item.symbol.endsWith("#__module__") ? "file" : "symbol",
          startLine: span?.startLine ?? 1,
          endLine: span?.endLine ?? 1,
          lines: item.estimatedLines,
        };
      }),
      ...deadFiles,
      ...currentDeadSymbols,
    ].sort((left, right) => compareText(left.symbol, right.symbol));

    const maxItems = integerFlag(args, "max-items") ?? 100;
    const limitedDead = newlyDead.slice(0, maxItems);
    const limitedGuards = guard.findings.slice(0, maxItems);
    const limitedDuplicates = introducedGroups.slice(0, maxItems);
    const limitedDependencies = dependencies.slice(0, maxItems);
    const truncated =
      limitedDead.length < newlyDead.length ||
      limitedGuards.length < guard.findings.length ||
      limitedDuplicates.length < introducedGroups.length ||
      limitedDependencies.length < dependencies.length;
    const baseRef = stringFlag(args, "base") ?? pair.baseRef;
    const brief: SessionBrief = {
      schemaVersion: "1.0",
      id: briefId(
        pair.baseCommit,
        pair.headCommit,
        newlyDead.map((item) => item.symbol),
        guard.findings,
      ),
      base: { ref: baseRef, commit: pair.baseCommit },
      head: { commit: pair.headCommit, dirty: pair.dirty },
      changedFiles: files,
      newlyDead: limitedDead,
      guardFindings: limitedGuards,
      duplicates: limitedDuplicates,
      dependencies: limitedDependencies,
      verificationCommand: `shrike clean --session --base ${baseRef}`,
      truncated,
    };

    if (booleanFlag(args, "json")) writeJson(brief);
    else {
      writeHuman(
        `session ${brief.id}: ${brief.newlyDead.length} newly dead, ` +
          `${brief.guardFindings.length} guard finding(s), ` +
          `${brief.duplicates.length} duplicate group(s), ` +
          `${brief.dependencies.length} unused dependency candidate(s)`,
      );
      for (const item of brief.newlyDead) {
        writeHuman(`  ${item.symbol}  ${item.file}:${item.startLine}-${item.endLine}  ${item.lines} line(s)`);
      }
      for (const finding of brief.guardFindings) {
        writeHuman(`  guard ${finding.file}:${finding.span.line}  ${finding.details.symbol}`);
      }
      writeHuman(`Next: ${brief.verificationCommand}`);
    }
    return brief.newlyDead.length > 0 ||
      brief.guardFindings.length > 0 ||
      brief.duplicates.length > 0 ||
      brief.dependencies.length > 0
      ? ExitCode.FINDINGS
      : ExitCode.OK;
  } finally {
    pair.cleanup();
  }
}
