import { readFileSync } from "node:fs";

import { booleanFlag, integerFlag, rejectUnknownFlags, stringFlag, type ParsedArgs } from "../args.ts";
import {
  cacheDirectory,
  engineConfig,
  loadConfig,
  type PolicyRule,
  type ShrikeConfig,
  type ZoneRule,
} from "../config.ts";
import { requestEngine } from "../engine.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { formatCount, writeHuman, writeJson } from "../output.ts";
import type {
  ArchitectureReport, DuplicationReport, FlagsReport, HealthReport, SecurityReport, StyleReport,
} from "../cli-types.ts";

function payload(config: ShrikeConfig, root: string, options: Record<string, unknown>): Record<string, unknown> {
  return {
    root,
    config: engineConfig(config),
    cacheDir: cacheDirectory(root, config),
    options,
  };
}

function acceptedIds(path: string): Set<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new UsageError(
      `could not read baseline ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const ids = new Set<string>();
  const collect = (value: unknown): void => {
    if (typeof value === "string") ids.add(value);
    else if (Array.isArray(value)) for (const item of value) collect(item);
    else if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      if (typeof record.id === "string") ids.add(record.id);
      if (Array.isArray(record.accepted)) collect(record.accepted);
      if (Array.isArray(record.cloneGroups)) collect(record.cloneGroups);
    }
  };
  collect(parsed);
  return ids;
}

export async function dupesCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "help", "mode", "near", "min-lines", "min-tokens", "max-groups",
    "fail-on", "baseline",
  ]);
  const config = await loadConfig(root);
  const mode = stringFlag(args, "mode") ?? config.analysis.duplication.mode;
  if (mode !== "strict" && mode !== "mild" && mode !== "weak") {
    throw new UsageError(`invalid --mode value: ${mode}; expected strict, mild, or weak`);
  }
  const report = await requestEngine<DuplicationReport>("dupes", payload(config, root, {
    mode,
    near: booleanFlag(args, "near") || config.analysis.duplication.near,
    minLines: integerFlag(args, "min-lines") ?? config.analysis.duplication.minLines,
    minTokens: integerFlag(args, "min-tokens") ?? config.analysis.duplication.minTokens,
    maxGroups: integerFlag(args, "max-groups") ?? config.analysis.duplication.maxGroups,
  }));

  const baseline = stringFlag(args, "baseline");
  if (baseline) {
    const accepted = acceptedIds(baseline);
    report.cloneGroups = report.cloneGroups.filter((group) => !accepted.has(group.id));
    report.summary.groups = report.cloneGroups.length;
    report.summary.instances = report.cloneGroups.reduce((sum, group) => sum + group.instances.length, 0);
    report.summary.duplicatedLines = report.cloneGroups.reduce(
      (sum, group) => sum + group.lines * Math.max(0, group.instances.length - 1),
      0,
    );
    report.summary.duplicatedBasisPoints = report.summary.lines === 0
      ? 0
      : Math.floor((report.summary.duplicatedLines * 10_000) / report.summary.lines);
  }

  if (booleanFlag(args, "json")) writeJson(report);
  else {
    writeHuman(
      `${report.summary.groups} clone group(s), ${report.summary.instances} instance(s), ` +
        `${(report.summary.duplicatedBasisPoints / 100).toFixed(2)}% duplicated lines`,
    );
    for (const group of report.cloneGroups) {
      writeHuman("");
      writeHuman(`${group.id}  ${group.lines} lines, ${group.tokens} tokens  family ${group.family}`);
      for (const instance of group.instances) {
        writeHuman(`  ${instance.file}:${instance.startLine}-${instance.endLine}`);
      }
    }
    for (const diagnostic of report.diagnostics) {
      writeHuman(`note: ${diagnostic.code}: ${diagnostic.message}${diagnostic.file ? ` (${diagnostic.file})` : ""}`);
    }
  }

  const failOn = integerFlag(args, "fail-on");
  return failOn !== undefined && report.summary.duplicatedBasisPoints > failOn
    ? ExitCode.FINDINGS
    : ExitCode.OK;
}

export async function healthCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, [
    "json", "help", "threshold", "crap-threshold", "hotspots", "coverage", "hotspot-days",
  ]);
  const config = await loadConfig(root);
  const hotspots = booleanFlag(args, "hotspots") || config.analysis.health.hotspots;
  const coveragePath = stringFlag(args, "coverage");
  let coverage: Array<{ symbol: string; coveredBasisPoints: number }> = [];
  if (coveragePath) {
    const { analyze } = await import("../session.ts");
    const { analyzeCoverage } = await import("@shrike/coverage");
    const { coverageBasisPoints } = await import("../health-inputs.ts");
    const snapshot = await analyze(root, config);
    coverage = coverageBasisPoints(
      analyzeCoverage(root, snapshot, { path: coveragePath }).records,
    );
  }
  const churn = hotspots
    ? (await import("../health-inputs.ts")).churnByFile(
        root,
        integerFlag(args, "hotspot-days") ?? 90,
      )
    : [];
  const report = await requestEngine<HealthReport>("health", payload(config, root, {
    complexityThreshold: integerFlag(args, "threshold") ?? config.analysis.health.complexityThreshold,
    crapThreshold: integerFlag(args, "crap-threshold") ?? config.analysis.health.crapThreshold,
    hotspots,
    coverage,
    churn,
  }));
  if (booleanFlag(args, "json")) writeJson(report);
  else {
    writeHuman(
      `${formatCount(report.summary.functions, "function")} in ${formatCount(report.summary.files, "file")}; ` +
        `${report.summary.highComplexity} above complexity threshold, ${report.summary.highCrap} above CRAP threshold`,
    );
    for (const entry of report.functions.slice(0, 25)) {
      const crap = entry.crapBasisPoints === undefined
        ? ""
        : `  CRAP ${(entry.crapBasisPoints / 100).toFixed(2)}`;
      writeHuman(
        `  ${entry.cyclomatic.toString().padStart(3)} cyclomatic  ${entry.cognitive
          .toString()
          .padStart(3)} cognitive${crap}  ${entry.symbol}:${entry.startLine}`,
      );
    }
    for (const hotspot of report.hotspots.slice(0, 10)) {
      writeHuman(`  hotspot ${hotspot.score}  ${hotspot.file}  ${hotspot.churn} commit(s)`);
    }
  }
  return report.summary.highComplexity > 0 || report.summary.highCrap > 0
    ? ExitCode.FINDINGS
    : ExitCode.OK;
}

function zoneRules(path: string): {
  preset?: string;
  zones: ZoneRule[];
  policies: PolicyRule[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new UsageError(
      `could not read zones ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (Array.isArray(parsed)) return { zones: parsed as ZoneRule[], policies: [] };
  if (typeof parsed === "object" && parsed !== null) {
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record.preset === "string" ? { preset: record.preset } : {}),
      zones: Array.isArray(record.zones) ? (record.zones as ZoneRule[]) : [],
      policies: Array.isArray(record.policies) ? (record.policies as PolicyRule[]) : [],
    };
  }
  throw new UsageError(`zones file ${path} must contain an array or an object with zones`);
}

export async function archCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["json", "help", "zones", "preset"]);
  const config = await loadConfig(root);
  const zonesPath = stringFlag(args, "zones");
  const fromFile = zonesPath
    ? zoneRules(zonesPath)
    : {
        zones: config.analysis.architecture.zones,
        policies: config.analysis.architecture.policies,
      };
  const preset = stringFlag(args, "preset") ?? fromFile.preset ?? config.analysis.architecture.preset ?? undefined;
  const report = await requestEngine<ArchitectureReport>("arch", payload(config, root, {
    preset: preset ?? null,
    zones: fromFile.zones,
    policies: fromFile.policies,
  }));
  if (booleanFlag(args, "json")) writeJson(report);
  else {
    writeHuman(`${report.summary.cycles} cycle(s), ${report.summary.violations} boundary violation(s)`);
    for (const cycle of report.cycles) {
      writeHuman(`  ${cycle.id}  ${cycle.size} symbol(s)  ${cycle.files.join(", ")}`);
      if (cycle.path.length > 0) writeHuman(`    ${cycle.path.join(" -> ")}`);
    }
    for (const violation of report.violations) {
      writeHuman(
        `  ${violation.sourceFile} -> ${violation.targetFile}  ${violation.sourceZone} -> ${violation.targetZone}  (${violation.rule})`,
      );
    }
    for (const diagnostic of report.diagnostics) {
      writeHuman(`note: ${diagnostic.code}: ${diagnostic.message}${diagnostic.file ? ` (${diagnostic.file})` : ""}`);
    }
  }
  return report.summary.cycles > 0 || report.summary.violations > 0 ? ExitCode.FINDINGS : ExitCode.OK;
}

export async function flagsCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["json", "help", "flag-age", "max-age-days", "providers"]);
  const config = await loadConfig(root);
  const providers = stringFlag(args, "providers")?.split(",").map((value) => value.trim()).filter(Boolean);
  const maxAgeDays = integerFlag(args, "max-age-days") ?? config.analysis.flags.maxAgeDays;
  let report = await requestEngine<FlagsReport>("flags", payload(config, root, {
    providers: providers ?? config.analysis.flags.providers,
    maxAgeDays,
  }));
  if (booleanFlag(args, "flag-age") || maxAgeDays !== null) {
    const { applyFlagAges } = await import("../flag-age.ts");
    report = applyFlagAges(root, report, Date.now(), maxAgeDays);
  }
  if (booleanFlag(args, "json")) writeJson(report);
  else {
    writeHuman(
      `${formatCount(report.summary.flags, "flag")}; ${report.summary.retirable} retirable; ` +
        `${report.summary.dynamicFiles} file(s) with dynamic access`,
    );
    for (const flag of report.flags) {
      const state = flag.dynamic ? "dynamic" : flag.state;
      const age = flag.ageDays === undefined || flag.ageDays === null
        ? ""
        : `  ${flag.ageDays}d`;
      writeHuman(
        `  ${flag.name}  ${flag.provider}  ${state}${age}  ${flag.retirement.join(", ") || "no retirement evidence"}`,
      );
    }
    for (const diagnostic of report.diagnostics) {
      writeHuman(`note: ${diagnostic.code}: ${diagnostic.message}${diagnostic.file ? ` (${diagnostic.file})` : ""}`);
    }
  }
  return report.summary.retirable > 0 ? ExitCode.FINDINGS : ExitCode.OK;
}

export function styleOptions(
  args: ParsedArgs,
  config: ShrikeConfig,
): { scope: "module" | "global"; allowUnused: boolean } {
  const scope = stringFlag(args, "css-scope") ?? config.analysis.styling.scope;
  if (scope !== "module" && scope !== "global") {
    throw new UsageError(`invalid --css-scope value: ${scope}; expected module or global`);
  }
  const allowUnused = booleanFlag(args, "allow-unused");
  // Global CSS can be consumed by external HTML, a CMS, or runtime code, so it
  // stays advisory until the caller explicitly opts in to reporting it.
  if (allowUnused && scope !== "global") {
    throw new UsageError("--allow-unused requires --css-scope global");
  }
  return { scope, allowUnused };
}

export async function styleCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["json", "help", "css-scope", "allow-unused"]);
  const config = await loadConfig(root);
  const { scope, allowUnused } = styleOptions(args, config);
  const report = await requestEngine<StyleReport>("style", payload(config, root, {
    scope,
    allowUnused,
  }));
  if (booleanFlag(args, "json")) writeJson(report);
  else {
    writeHuman(
      `${formatCount(report.summary.classes, "class", "classes")}; ${report.summary.unused} unused; ` +
        `${report.summary.unusedKeyframes} keyframes; ${report.summary.unusedFontFaces} font-face; ` +
        `${report.summary.unusedTokens} token(s); ` +
        `${report.summary.duplicates} duplicate block(s); ${report.summary.brokenReferences} broken reference(s)`,
    );
    for (const entry of report.unusedClasses) {
      writeHuman(
        `  ${entry.file}:${entry.span.line}  .${entry.name}  ${entry.deletable ? "deletable" : entry.reason}`,
      );
    }
    for (const [label, entries] of [
      ["@keyframes", report.unusedKeyframes],
      ["@font-face", report.unusedFontFaces],
      ["token", report.unusedTokens],
    ] as const) {
      for (const entry of entries) {
        writeHuman(
          `  ${entry.file}:${entry.span.line}  ${label} ${entry.name}  ${entry.deletable ? "deletable" : entry.reason}`,
        );
      }
    }
    for (const reference of report.brokenReferences) {
      writeHuman(`  ${reference.file}  ${reference.kind} ${reference.name}: ${reference.detail}`);
    }
    for (const diagnostic of report.diagnostics) {
      writeHuman(`note: ${diagnostic.code}: ${diagnostic.message}${diagnostic.file ? ` (${diagnostic.file})` : ""}`);
    }
  }
  return report.summary.brokenReferences > 0 ? ExitCode.FINDINGS : ExitCode.OK;
}

export async function securityCommand(root: string, args: ParsedArgs): Promise<number> {
  rejectUnknownFlags(args, ["json", "help"]);
  const config = await loadConfig(root);
  const report = await requestEngine<SecurityReport>("security", {
    root,
    config: engineConfig(config),
    cacheDir: cacheDirectory(root, config),
  });
  if (booleanFlag(args, "json")) writeJson(report);
  else {
    writeHuman(
      `${formatCount(report.summary.candidates, "candidate")}; ${report.summary.sanitized} sanitized; ` +
        `${report.summary.blindSpots} blind spot(s)`,
    );
    for (const candidate of report.candidates) {
      writeHuman(
        `  ${candidate.file}:${candidate.span.line}  ${candidate.source} -> ${candidate.sink}  ` +
          `${candidate.sanitized ? "sanitized" : candidate.confidence}`,
      );
    }
    for (const spot of report.blindSpots) {
      writeHuman(`  ${spot.file}:${spot.span.line}  ${spot.kind}: ${spot.reason}`);
    }
  }
  return ExitCode.OK;
}
