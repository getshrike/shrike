import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  isRecord,
  positiveInteger,
  readJsonc,
  stringArray,
  uniqueSorted,
} from "./jsonc.ts";
import type { MigrationConfig, MigrationResult, MigrationSource } from "./types.ts";

interface Candidate {
  name: string;
  paths: string[];
}

const SOURCES: Candidate[] = [
  { name: "knip", paths: ["knip.json", "knip.jsonc", ".knip.json", ".knip.jsonc"] },
  { name: "fallow", paths: [".fallowrc.json", ".fallowrc", "fallow.json", "fallow.jsonc"] },
  { name: "jscpd", paths: [".jscpd.json", "jscpd.json"] },
  { name: "ts-prune", paths: [".ts-prunerc", "ts-prune.json", ".ts-prune.json"] },
  { name: "depcheck", paths: [".depcheckrc", ".depcheckrc.json", "depcheck.json"] },
  { name: "unimported", paths: [".unimportedrc.json", "unimported.json"] },
];

function arrays(value: unknown): string[] {
  return uniqueSorted(stringArray(value));
}

function addArray(config: MigrationConfig, key: "include" | "ignore" | "ignoreDependencies" | "publicApi", values: string[]): void {
  if (values.length === 0) return;
  config[key] = uniqueSorted([...(config[key] ?? []), ...values]);
}

function mapKnip(value: Record<string, unknown>): { config: MigrationConfig; notes: string[] } {
  const config: MigrationConfig = {};
  const notes: string[] = [];
  addArray(config, "include", arrays(value.project));
  addArray(config, "ignore", arrays(value.ignore));
  addArray(config, "ignoreDependencies", arrays(value.ignoreDependencies));
  // Shrike has no arbitrary entry-glob setting. Protecting entry files as
  // public API is the fail-closed translation: they stay out of candidates.
  addArray(config, "publicApi", arrays(value.entry));
  if (value.workspaces !== undefined) notes.push("knip workspaces are not mapped; configure per-package ignore globs manually");
  if (value.ignoreWorkspaces !== undefined) notes.push("knip ignoreWorkspaces is not mapped");
  if (value.ignoreBinaries !== undefined) notes.push("knip ignoreBinaries is not mapped");
  return { config, notes };
}

function mapFallow(value: Record<string, unknown>): { config: MigrationConfig; notes: string[] } {
  const config: MigrationConfig = {};
  const notes: string[] = [];
  addArray(config, "include", arrays(value.include ?? value.project));
  addArray(config, "ignore", arrays(value.ignore));
  addArray(config, "ignoreDependencies", arrays(value.ignoreDependencies));
  addArray(config, "publicApi", arrays(value.entry));
  if (value.rules !== undefined) notes.push("fallow rules are not mapped; Shrike reports evidence instead of rule scores");
  return { config, notes };
}

function mapJscpd(value: Record<string, unknown>): { config: MigrationConfig; notes: string[] } {
  const config: MigrationConfig = {};
  const notes: string[] = [];
  const minLines = positiveInteger(value.minLines);
  const minTokens = positiveInteger(value.minTokens);
  if (minLines !== undefined || minTokens !== undefined) {
    config.analysis = { duplication: {} };
    if (minLines !== undefined) config.analysis.duplication!.minLines = minLines;
    if (minTokens !== undefined) config.analysis.duplication!.minTokens = minTokens;
  }
  addArray(config, "ignore", arrays(value.ignore));
  if (value.threshold !== undefined) notes.push("jscpd threshold is a CI gate, not a Shrike config key; use --fail-on with shrike dupes");
  if (value.format !== undefined) notes.push("jscpd format is not mapped; Shrike always analyzes JS/TS");
  return { config, notes };
}

function mapTsPrune(value: Record<string, unknown>): { config: MigrationConfig; notes: string[] } {
  const config: MigrationConfig = {};
  const notes: string[] = [];
  addArray(config, "ignore", arrays(value.ignore));
  if (typeof value.tsconfig === "string" && value.tsconfig.length > 0) config.tsconfig = value.tsconfig;
  if (value.skip !== undefined) notes.push("ts-prune skip is not mapped");
  return { config, notes };
}

function mapDepcheck(value: Record<string, unknown>): { config: MigrationConfig; notes: string[] } {
  const config: MigrationConfig = {};
  const notes: string[] = [];
  addArray(config, "ignoreDependencies", arrays(value.ignores ?? value.ignoreDependencies));
  addArray(config, "ignore", arrays(value.ignorePatterns ?? value.ignore));
  if (value.specials !== undefined) notes.push("depcheck specials are not mapped; add any false positives to ignoreDependencies");
  if (value.skipMissing !== undefined) notes.push("depcheck skipMissing is not mapped");
  return { config, notes };
}

function mapUnimported(value: Record<string, unknown>): { config: MigrationConfig; notes: string[] } {
  const config: MigrationConfig = {};
  const notes: string[] = [];
  addArray(config, "publicApi", arrays(value.entry));
  addArray(config, "ignore", arrays(value.ignoreUnimported ?? value.ignore));
  addArray(config, "ignore", arrays(value.ignoreUnused));
  if (value.extensions !== undefined) notes.push("unimported extensions are not mapped; Shrike includes JS/TS by default");
  return { config, notes };
}

const MAPPERS: Record<string, (value: Record<string, unknown>) => { config: MigrationConfig; notes: string[] }> = {
  knip: mapKnip,
  fallow: mapFallow,
  jscpd: mapJscpd,
  "ts-prune": mapTsPrune,
  depcheck: mapDepcheck,
  unimported: mapUnimported,
};

/** Read every supported config that exists at the repository root. */
export function discoverSources(root: string): MigrationSource[] {
  const sources: MigrationSource[] = [];
  for (const source of SOURCES) {
    const path = source.paths.find((candidate) => existsSync(join(root, candidate)));
    if (path === undefined) continue;
    let parsed: unknown;
    try {
      parsed = readJsonc(join(root, path));
    } catch (error) {
      sources.push({
        name: source.name,
        path,
        config: {},
        notes: [`could not parse ${path}: ${error instanceof Error ? error.message : String(error)}`],
      });
      continue;
    }
    if (!isRecord(parsed)) {
      sources.push({ name: source.name, path, config: {}, notes: [`${path} is not a JSON object`] });
      continue;
    }
    const mapped = MAPPERS[source.name]!(parsed);
    sources.push({ name: source.name, path, config: mapped.config, notes: mapped.notes });
  }
  return sources;
}

/** Merge source configs in the documented order without silently overwriting conflicts. */
export function mergeSources(sources: MigrationSource[]): MigrationResult {
  const config: MigrationConfig = {};
  const notes: string[] = [];
  for (const source of sources) {
    notes.push(...source.notes.map((note) => `${source.name}: ${note}`));
    const patch = source.config;
    if (patch.include) addArray(config, "include", patch.include);
    if (patch.ignore) addArray(config, "ignore", patch.ignore);
    if (patch.ignoreDependencies) addArray(config, "ignoreDependencies", patch.ignoreDependencies);
    if (patch.publicApi) addArray(config, "publicApi", patch.publicApi);
    if (patch.entryAdapters) config.entryAdapters = uniqueSorted([...(config.entryAdapters ?? []), ...patch.entryAdapters]);
    if (patch.tsconfig !== undefined) {
      if (config.tsconfig !== undefined && config.tsconfig !== patch.tsconfig) {
        notes.push(`${source.name}: tsconfig ${patch.tsconfig} conflicts with ${String(config.tsconfig)}; keeping the first`);
      } else if (config.tsconfig === undefined) {
        config.tsconfig = patch.tsconfig;
      }
    }
    const duplication = patch.analysis?.duplication;
    if (duplication) {
      config.analysis ??= {};
      config.analysis.duplication ??= {};
      for (const key of ["minLines", "minTokens"] as const) {
        const value = duplication[key];
        if (value === undefined) continue;
        const existing = config.analysis.duplication[key];
        if (existing !== undefined && existing !== value) {
          notes.push(`${source.name}: duplication.${key} ${value} conflicts with ${existing}; keeping the first`);
        } else if (existing === undefined) {
          config.analysis.duplication[key] = value;
        }
      }
    }
  }
  if (config.include?.length === 0) delete config.include;
  if (config.ignore?.length === 0) delete config.ignore;
  return { sources, config, notes: uniqueSorted(notes) };
}

export function migrate(root: string): MigrationResult {
  return mergeSources(discoverSources(root));
}
