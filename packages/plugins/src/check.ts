import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import {
  PLUGIN_CAPABILITIES,
  type PluginCapability,
  type PluginCheckResult,
  type PluginDiagnostic,
  type PluginManifest,
} from "./types.ts";

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const KEYS = new Set(["name", "version", "description", "capabilities", "entry"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate a parsed manifest without reading or running its entry module. */
export function validatePluginManifest(value: unknown): {
  manifest?: PluginManifest;
  diagnostics: PluginDiagnostic[];
} {
  const diagnostics: PluginDiagnostic[] = [];
  if (!isRecord(value)) {
    return {
      diagnostics: [{ code: "plugin_manifest_type", message: "manifest must be a JSON object" }],
    };
  }
  for (const key of Object.keys(value)) {
    if (!KEYS.has(key)) {
      diagnostics.push({
        code: "plugin_unknown_key",
        message: `unknown manifest key: ${key}`,
        path: key,
      });
    }
  }
  const name = value.name;
  if (typeof name !== "string" || !NAME.test(name)) {
    diagnostics.push({
      code: "plugin_invalid_name",
      message: "name must match ^[a-z0-9][a-z0-9-]*$",
      path: "name",
    });
  }
  const version = value.version;
  if (typeof version !== "string" || !VERSION.test(version)) {
    diagnostics.push({
      code: "plugin_invalid_version",
      message: "version must be a semantic version such as 1.0.0",
      path: "version",
    });
  }
  if (value.description !== undefined && typeof value.description !== "string") {
    diagnostics.push({
      code: "plugin_invalid_description",
      message: "description must be a string",
      path: "description",
    });
  }
  const capabilities = value.capabilities;
  if (!Array.isArray(capabilities) || capabilities.length === 0) {
    diagnostics.push({
      code: "plugin_invalid_capabilities",
      message: `capabilities must be a non-empty array of ${PLUGIN_CAPABILITIES.join(", ")}`,
      path: "capabilities",
    });
  } else {
    const seen = new Set<string>();
    for (const capability of capabilities) {
      if (typeof capability !== "string" || !PLUGIN_CAPABILITIES.includes(capability as PluginCapability)) {
        diagnostics.push({
          code: "plugin_invalid_capability",
          message: `unknown capability: ${String(capability)}`,
          path: "capabilities",
        });
      } else if (seen.has(capability)) {
        diagnostics.push({
          code: "plugin_duplicate_capability",
          message: `duplicate capability: ${capability}`,
          path: "capabilities",
        });
      } else {
        seen.add(capability);
      }
    }
  }
  if (value.entry !== undefined && (typeof value.entry !== "string" || value.entry.length === 0)) {
    diagnostics.push({
      code: "plugin_invalid_entry",
      message: "entry must be a non-empty repository-relative path",
      path: "entry",
    });
  }
  if (diagnostics.length > 0) return { diagnostics };
  return {
    manifest: {
      name: name as string,
      version: version as string,
      ...(typeof value.description === "string" ? { description: value.description } : {}),
      capabilities: capabilities as PluginCapability[],
      ...(typeof value.entry === "string" ? { entry: value.entry } : {}),
    },
    diagnostics,
  };
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Validate a plugin manifest and its entry path.
 *
 * This never imports the entry module, so `shrike plugin-check` is safe on an
 * untrusted checkout. It also refuses a manifest or entry outside the root.
 */
export function checkPlugin(root: string, manifestPath: string): PluginCheckResult {
  const path = resolve(root, manifestPath);
  const diagnostics: PluginDiagnostic[] = [];
  if (!inside(root, path)) {
    return {
      valid: false,
      path,
      diagnostics: [{
        code: "plugin_outside_root",
        message: "plugin manifest must be inside the repository root",
        path: manifestPath,
      }],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return {
      valid: false,
      path,
      diagnostics: [{
        code: "plugin_unreadable",
        message: `could not read manifest: ${error instanceof Error ? error.message : String(error)}`,
        path: manifestPath,
      }],
    };
  }
  const validated = validatePluginManifest(parsed);
  diagnostics.push(...validated.diagnostics);
  const manifest = validated.manifest;
  if (manifest && manifest.capabilities.length > 0 && manifest.entry === undefined) {
    diagnostics.push({
      code: "plugin_entry_missing",
      message: "a plugin with capabilities must declare an entry module",
      path: "entry",
    });
  }
  if (manifest?.entry !== undefined) {
    const entry = resolve(dirname(path), manifest.entry);
    if (!inside(root, entry)) {
      diagnostics.push({
        code: "plugin_entry_outside_root",
        message: "entry module must be inside the repository root",
        path: manifest.entry,
      });
    } else if (!existsSync(entry) || !statSync(entry).isFile()) {
      diagnostics.push({
        code: "plugin_entry_not_found",
        message: "entry module does not exist or is not a file",
        path: manifest.entry,
      });
    }
  }
  return {
    valid: diagnostics.length === 0,
    path,
    ...(manifest ? { manifest } : {}),
    diagnostics,
  };
}
