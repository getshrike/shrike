import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import { booleanFlag, rejectUnknownFlags, stringFlag, type ParsedArgs } from "../args.ts";
import { analysisSelection } from "../cleanup.ts";
import { loadConfig, engineConfig, cacheDirectory } from "../config.ts";
import { deltaRelevantFiles } from "../delta-files.ts";
import { requestEngine } from "../engine.ts";
import { CliError, ExitCode, RevertFailedError, UsageError } from "../errors.ts";
import { formatCount, writeHuman, writeJson } from "../output.ts";
import { RecoveryError, restoreRecoverySnapshot } from "../recovery.ts";
import { SafePathError } from "../safe-path.ts";
import { VERSION, PROTOCOL_VERSION } from "../version.ts";
import { detectRepositoryChecks } from "@shrike/verifier";
import { loadBuildEvidence } from "../build.ts";
import { readReceipt, listReceipts, receiptsDir, summarizeReceipts } from "@shrike/receipts";
import { analyze, analyzePair, baseSourceTexts, guardPayload } from "../session.ts";
import { storePlan } from "../plan-store.ts";
import { renderDelta, renderPlan } from "../render.ts";
import type { BuildJoinResult, GuardReport, Plan } from "../cli-types.ts";

export function versionCommand(args: ParsedArgs): number {
  rejectUnknownFlags(args, ["json", "help"]);
  const value = { name: "shrike", version: VERSION, protocolVersion: PROTOCOL_VERSION, engine: "rust" };
  if (booleanFlag(args, "json")) writeJson(value);
  else writeHuman(`shrike ${VERSION} (protocol ${PROTOCOL_VERSION})`);
  return ExitCode.OK;
}

/**
 * When the project's typecheck script is exactly `tsc --noEmit` and
 * TypeScript is installed (or declared in the manifest), scaffold the direct
 * node invocation instead of the package-manager wrapper: agents working in
 * scratch trees (where `node_modules/.bin` links may be absent) hand-edit
 * the scaffold to this form today, and the direct command is what they
 * converge on. It also runs on stock CI runners with no package manager
 * installed beyond the project's own install step.
 */
function directTypecheckCommand(root: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    if ((manifest.scripts?.typecheck ?? "").trim() !== "tsc --noEmit") return null;
    // Installed, or merely declared: either way the direct invocation works
    // wherever dependencies are installed (including CI), unlike a
    // package-manager wrapper (`pnpm run …`) whose binary may not exist on
    // a stock runner. This is the form agents converge on by hand-editing.
    const declared = "typescript" in (manifest.devDependencies ?? {}) || "typescript" in (manifest.dependencies ?? {});
    if (!declared && !existsSync(join(root, "node_modules", "typescript", "bin", "tsc"))) return null;
  } catch {
    return null;
  }
  return "node node_modules/typescript/bin/tsc --noEmit";
}

export function scaffoldConfigText(root: string): string {
  const detected = detectRepositoryChecks(root, { tier: "standard" });
  const directTypecheck = directTypecheckCommand(root);
  const checksBlock = detected.length === 0
    ? "  checks: [],"
    : `  checks: [\n${detected.map((check) => `    { name: ${JSON.stringify(check.name)}, command: ${JSON.stringify(check.name === "typecheck" && directTypecheck ? directTypecheck : check.command)}${check.timeoutMs ? `, timeoutMs: ${check.timeoutMs}` : ""}${check.reruns ? `, reruns: ${check.reruns}` : ""} },`).join("\n")}\n  ],`;
  return `import type { ShrikeConfig } from "getshrike/config";

/** Shrike configuration. See schemas/config.schema.json. */
const config: Partial<ShrikeConfig> = {
  entryPolicy: "local",
  testEntries: true,
  includeGenerated: false,
  batchPolicy: { maxSymbols: 250, maxFiles: 100, maxLiveGraphPercent: 5, allowOversized: false },
${checksBlock}
};

export default config;
`;
}

/** Write the scaffolded config + gitignore entry if no config exists yet. */
export function writeScaffoldedConfig(root: string): boolean {
  const path = join(root, "shrike.config.ts");
  if (existsSync(path)) return false;
  writeFileSync(path, scaffoldConfigText(root));
  const ignorePath = join(root, ".gitignore");
  const existing = existsSync(ignorePath) ? readFileSync(ignorePath, "utf8") : "";
  if (!existing.split("\n").includes(".shrike/")) {
    writeFileSync(ignorePath, `${existing.endsWith("\n") || existing.length === 0 ? existing : `${existing}\n`}.shrike/\n`);
  }
  return true;
}

export function initCommand(root: string, args: ParsedArgs): number {
  rejectUnknownFlags(args, ["json", "help", "force"]);
  const force = booleanFlag(args, "force");
  const path = join(root, "shrike.config.ts");
  if (existsSync(path) && !force) throw new UsageError("shrike.config.ts already exists; pass --force to replace it");
  writeFileSync(path, scaffoldConfigText(root));
  const ignorePath = join(root, ".gitignore");
  const existing = existsSync(ignorePath) ? readFileSync(ignorePath, "utf8") : "";
  if (!existing.split("\n").includes(".shrike/")) {
    writeFileSync(ignorePath, `${existing.endsWith("\n") || existing.length === 0 ? existing : `${existing}\n`}.shrike/\n`);
  }
  if (booleanFlag(args, "json")) writeJson({ created: ["shrike.config.ts", ".gitignore"], next: "shrike clean --all --in-place", note: "Skip scan/plan/dry-run/explain audits: clean verifies every batch, quarantines rejections, and writes receipts." });
  else {
    writeHuman("Created shrike.config.ts and added .shrike/ to .gitignore.");
    writeHuman("Next: shrike clean --all --in-place (verified batches commit on a cleanup branch in this checkout; an uncommitted config is accepted; skip scan/plan/dry-run audits — clean verifies each batch).");
  }
  return ExitCode.OK;
}
export async function deltaCommand(root: string, args: ParsedArgs): Promise<number> {
  const failOn = stringFlag(args, "fail-on") ?? "newly-dead";
  if (failOn !== "newly-dead" && failOn !== "never") {
    throw new UsageError(`invalid --fail-on value: ${failOn}; expected newly-dead or never`);
  }
  // analyzePair rejects unknown flags; consume this one first so the shared
  // analyzer does not need to know about delta-only policy.
  args.values.delete("fail-on");
  // Only newly dead symbols and files can produce an added-suppression
  // warning. Reading every head file would make a warm delta scale with the
  // repository size for a handful of findings.
  const pair = await analyzePair(root, args, { lean: true });
  try {
    const { addedSuppressionWarnings, parseSuppressions, parseSuppressionsFromText, symbolLineMap } =
      await import("../suppressions.ts");
    const relevantFiles = deltaRelevantFiles(pair.delta);
    const baseSuppressions = parseSuppressionsFromText(
      relevantFiles,
      relevantFiles.length > 0 ? await baseSourceTexts(pair, relevantFiles) : new Map(),
    );
    const headSuppressions = parseSuppressions(root, relevantFiles);
    const warnings = addedSuppressionWarnings(
      baseSuppressions,
      headSuppressions,
      pair.delta.newlyDead,
      pair.delta.newlyDeadFiles,
      symbolLineMap(pair.head.symbols),
    );
    const delta = warnings.length > 0
      ? { ...pair.delta, diagnostics: [...pair.delta.diagnostics, ...warnings] }
      : pair.delta;
    if (booleanFlag(args, "json")) writeJson(delta);
    else renderDelta(delta);
    if (failOn === "never") return ExitCode.OK;
    return pair.delta.newlyDead.length > 0 || pair.delta.newlyDeadFiles.length > 0
      ? ExitCode.FINDINGS : ExitCode.OK;
  } finally { pair.cleanup(); }
}
export async function planCommand(root: string, args: ParsedArgs): Promise<number> {
  const analysis = analysisSelection(args);
  const cleanupRequested = booleanFlag(args, "cleanup") || analysis !== undefined;
  const pair = await analyzePair(root, args, {
    extraFlags: ["cleanup", "with", "tests", "routes", "build"],
  });
  try {
    const config = await loadConfig(root);
    if (cleanupRequested) {
      const { projectCleanupForRoot, guardCandidates } = await import("../cleanup.ts");
      const { buildCleanupPlan, renderCleanupPlan } = await import("../cleanup-plan.ts");
      const guard = await requestEngine<GuardReport>("guard", guardPayload(pair, root));
      const { projection, suppressions } = await projectCleanupForRoot(
        root,
        pair.head,
        config,
        analysis,
        stringFlag(args, "build"),
        guardCandidates(guard.findings),
      );
      const plan = buildCleanupPlan(projection);
      mkdirSync(join(root, ".shrike"), { recursive: true });
      writeFileSync(
        join(root, ".shrike", "last-cleanup-plan.json"),
        `${JSON.stringify({ ...plan, ...(suppressions ? { suppressions } : {}) }, null, 2)}\n`,
      );
      if (booleanFlag(args, "json")) {
        writeJson({ ...plan, ...(suppressions ? { suppressions } : {}) });
      } else {
        writeHuman(renderCleanupPlan(plan));
      }
      return plan.totals.actionable > 0 || plan.totals.blocked > 0
        ? ExitCode.FINDINGS
        : ExitCode.OK;
    }
    const plan = await requestEngine<Plan>("plan", { snapshot: pair.head, delta: pair.delta, config: engineConfig(config) });
    mkdirSync(join(root, ".shrike"), { recursive: true });
    writeFileSync(join(root, ".shrike", "last-plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
    storePlan(root, pair, plan, config.verification.tier);
    if (booleanFlag(args, "json")) writeJson(plan);
    else renderPlan(plan);
    return plan.totals.symbols > 0 ? ExitCode.FINDINGS : ExitCode.OK;
  } finally { pair.cleanup(); }
}
export function receiptCommand(root: string, args: ParsedArgs): number {
  rejectUnknownFlags(args, ["json", "help", "summary"]);
  const id = args.positionals[0];
  if (booleanFlag(args, "summary")) {
    if (id) throw new UsageError("receipt --summary does not take a receipt id");
    const directory = receiptsDir(root);
    const summary = summarizeReceipts(
      listReceipts(root).map((name) => readReceipt(join(directory, name))),
    );
    if (booleanFlag(args, "json")) {
      writeJson(summary);
    } else {
      const { cleanupVelocity } = summary;
      writeHuman(
        `Receipts: ${formatCount(summary.receipts, "receipt")} ` +
          `(${summary.verified} verified, ${summary.flaky} flaky, ` +
          `${summary.rejected} rejected, ${summary.other} other)`,
      );
      writeHuman(
        `Removed: ${formatCount(summary.linesRemoved, "line")}, ` +
          `${formatCount(summary.symbolsRemoved, "symbol")}, ` +
          `${formatCount(summary.filesRemoved, "file")}`,
      );
      writeHuman(
        `Cleanup velocity: ${cleanupVelocity.linesPerVerifiedBatch} lines/batch, ` +
          `${cleanupVelocity.symbolsPerVerifiedBatch} symbols/batch, ` +
          `${cleanupVelocity.filesPerVerifiedBatch} files/batch ` +
          `over ${formatCount(cleanupVelocity.verifiedBatches, "verified batch", "verified batches")}`,
      );
    }
    return ExitCode.OK;
  }
  if (!id) {
    const receipts = listReceipts(root);
    if (booleanFlag(args, "json")) writeJson({ receipts });
    else writeHuman(receipts.length > 0 ? receipts.join("\n") : "No receipts.");
    return ExitCode.OK;
  }
  if (!/^rcpt_[A-Za-z0-9]{8,64}$/.test(id)) {
    throw new UsageError("receipt id must look like rcpt_<hex>");
  }
  const receipt = readReceipt(join(root, ".shrike", "receipts", `${id}.json`));
  if (booleanFlag(args, "json")) writeJson(receipt);
  else writeHuman(`${receipt.id} ${receipt.outcome} ${receipt.createdAt}`);
  return ExitCode.OK;
}

export function recoverCommand(root: string, args: ParsedArgs): number {
  rejectUnknownFlags(args, ["json", "help"]);
  const input = args.positionals[0];
  if (!input) throw new UsageError("recover requires a recovery snapshot path");
  try {
    const result = restoreRecoverySnapshot(root, input);
    if (booleanFlag(args, "json")) {
      writeJson({ restored: result.restored, snapshot: result.snapshot.id });
    } else {
      writeHuman(`Restored ${formatCount(result.restored.length, "file")} from ${input}.`);
    }
    return ExitCode.OK;
  } catch (error) {
    if (error instanceof SafePathError) {
      const snapshot = error instanceof RecoveryError ? error.snapshotPath : null;
      throw new RevertFailedError(error.message, snapshot ?? input);
    }
    throw error;
  }
}

export async function proofCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["json", "help"]);
  const symbol = args.positionals[0];
  if (!symbol) throw new UsageError("proof requires a symbol key (path#Name)");
  const config = await loadConfig(root);
  const snapshot = await analyze(root, config);
  const proof = await requestEngine("proof", { snapshot, symbol });
  if (booleanFlag(args, "json")) writeJson(proof);
  else writeHuman(JSON.stringify(proof, null, 2));
  return ExitCode.OK;
}

export async function evidenceCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "build", "require-build-evidence", "help", "run-build",
    "build-command", "no-client-boundary-leaks",
  ]);
  const loaded = loadBuildEvidence(root, stringFlag(args, "build"), {
    runBuild: booleanFlag(args, "run-build"),
    buildCommand: stringFlag(args, "build-command"),
  });
  if (loaded.error) {
    throw new CliError(ExitCode.COULD_NOT_RUN, "build-evidence", loaded.error);
  }
  if (booleanFlag(args, "no-client-boundary-leaks")) {
    loaded.evidence.clientBoundaryLeaks = false;
  }
  const config = await loadConfig(root);
  const snapshot = await analyze(root, config);
  const result = await requestEngine<BuildJoinResult>("join-build", {
    snapshot,
    build: loaded.evidence,
  });
  if (booleanFlag(args, "require-build-evidence") && !["full", "partial"].includes(result.status)) {
    const reason = loaded.failure
      ? `build failed: ${loaded.failure}`
      : `status is ${result.status}`;
    throw new CliError(
      ExitCode.COULD_NOT_RUN,
      "build-evidence-required",
      `build evidence is required but ${reason}`,
    );
  }
  const payload = {
    ...result,
    evidence: {
      path: loaded.path,
      source: loaded.evidence.source,
      version: loaded.evidence.version,
      snapshotHash: loaded.evidence.snapshotHash,
      unknownRecords: loaded.evidence.unknownRecords,
      ...(loaded.failure ? { failure: loaded.failure } : {}),
    },
  };
  if (booleanFlag(args, "json")) writeJson(payload);
  else writeHuman(JSON.stringify(payload, null, 2));
  return ExitCode.OK;
}
export async function cacheCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["json", "help"]);
  const action = args.positionals[0];
  const config = await loadConfig(root);
  const cacheDir = cacheDirectory(root, config);
  if (action === "clean") {
    rmSync(cacheDir, { recursive: true, force: true });
    if (booleanFlag(args, "json")) writeJson({ cleaned: relative(root, cacheDir) });
    else writeHuman("Cache cleaned.");
    return ExitCode.OK;
  }
  if (action === "verify") {
    const snapshots = join(cacheDir, "snapshots");
    const entries = existsSync(snapshots)
      ? readdirSync(snapshots).filter((name) => name.endsWith(".bin"))
      : [];
    const broken: string[] = [];
    for (const name of entries) {
      try {
        const bytes = readFileSync(join(snapshots, name));
        const magic = Buffer.from("SHRIKE-SNAPSHOT\0", "latin1");
        if (!bytes.subarray(0, magic.length).equals(magic)) throw new Error("missing magic");
        const newline = bytes.indexOf(0x0a, magic.length);
        if (newline < 0) throw new Error("missing header");
        const header = JSON.parse(bytes.subarray(magic.length, newline).toString("utf8")) as {
          format?: number;
          schemaVersion?: string;
          bytes?: number;
        };
        if (
          header.format !== 1 ||
          header.schemaVersion !== "1.0" ||
          header.bytes !== bytes.length - newline - 1
        ) {
          broken.push(name);
        }
      } catch {
        broken.push(name);
      }
    }
    const result = { path: relative(root, cacheDir), entries: entries.length, broken };
    if (booleanFlag(args, "json")) writeJson(result);
    else writeHuman(entries.length === 0 ? "Cache is empty." : `Cache: ${entries.length} snapshot(s), ${broken.length} broken.`);
    return broken.length === 0 ? ExitCode.OK : ExitCode.FINDINGS;
  }
  throw new UsageError("usage: shrike cache clean|verify");
}
