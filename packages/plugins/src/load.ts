import { pathToFileURL } from "node:url";

import { checkPlugin } from "./check.ts";
import type {
  LoadedPlugin,
  PluginEntryAdapter,
  PluginModule,
} from "./types.ts";

export class PluginLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginLoadError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateEntries(value: unknown): PluginEntryAdapter[] {
  if (!Array.isArray(value)) throw new PluginLoadError("entries adapter must be an array");
  return value.map((item, index) => {
    if (!isRecord(item) || typeof item.glob !== "string" || item.glob.length === 0) {
      throw new PluginLoadError(`entries[${index}] must have a non-empty glob`);
    }
    if (item.framework !== undefined && typeof item.framework !== "string") {
      throw new PluginLoadError(`entries[${index}].framework must be a string`);
    }
    return {
      glob: item.glob,
      ...(typeof item.framework === "string" ? { framework: item.framework } : {}),
    };
  }).sort((left, right) =>
    left.glob < right.glob ? -1 : left.glob > right.glob ? 1 : 0);
}

function validateFileTypes(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new PluginLoadError("fileTypes adapter must be an array of non-empty strings");
  }
  return [...new Set(value as string[])].sort();
}

function validateReporters(value: unknown): Record<string, (report: unknown) => string> {
  if (!isRecord(value)) throw new PluginLoadError("reporters adapter must be an object");
  const reporters: Record<string, (report: unknown) => string> = {};
  for (const key of Object.keys(value).sort()) {
    const reporter = value[key];
    if (typeof reporter !== "function") {
      throw new PluginLoadError(`reporter ${key} must be a function`);
    }
    reporters[key] = reporter as (report: unknown) => string;
  }
  return reporters;
}

/**
 * Load a plugin's host-side adapters.
 *
 * This is the only function that imports plugin code. It is never called by
 * `plugin-check`, the engine, or the default analysis path.
 */
export async function loadPlugin(root: string, manifestPath: string): Promise<LoadedPlugin> {
  const checked = checkPlugin(root, manifestPath);
  if (!checked.valid || !checked.manifest) {
    const detail = checked.diagnostics.map((item) => item.message).join("; ");
    throw new PluginLoadError(`invalid plugin manifest: ${detail}`);
  }
  const manifest = checked.manifest;
  if (manifest.entry === undefined) {
    throw new PluginLoadError("plugin has no entry module");
  }
  const entry = new URL(manifest.entry, pathToFileURL(checked.path));
  let imported: unknown;
  try {
    imported = await import(entry.href);
  } catch (error) {
    throw new PluginLoadError(
      `could not load ${manifest.entry}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(imported)) throw new PluginLoadError("plugin module must export an object");
  const module = imported as PluginModule;
  const entries = manifest.capabilities.includes("entries")
    ? validateEntries(module.entries ?? [])
    : [];
  const fileTypes = manifest.capabilities.includes("file-types")
    ? validateFileTypes(module.fileTypes ?? [])
    : [];
  const reporters = manifest.capabilities.includes("reporters")
    ? validateReporters(module.reporters ?? {})
    : {};
  return { manifest, entries, fileTypes, reporters };
}
