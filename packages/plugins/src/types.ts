/** Host-side plugin contract. The Rust engine never sees or loads these. */

export const PLUGIN_CAPABILITIES = ["entries", "file-types", "reporters"] as const;
export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

export interface PluginManifest {
  name: string;
  version: string;
  description?: string;
  capabilities: PluginCapability[];
  /** Repository-relative module path. Loaded only by an explicit host action. */
  entry?: string;
}

export interface PluginEntryAdapter {
  /** Repository-relative glob that should seed an entry. */
  glob: string;
  /** Optional framework label recorded in diagnostics. */
  framework?: string;
}

export interface PluginModule {
  entries?: PluginEntryAdapter[];
  fileTypes?: string[];
  /** Named reporter functions. The report is the cleanup report object. */
  reporters?: Record<string, (report: unknown) => string>;
}

export interface PluginDiagnostic {
  code: string;
  message: string;
  path?: string;
}

export interface PluginCheckResult {
  valid: boolean;
  path: string;
  manifest?: PluginManifest;
  diagnostics: PluginDiagnostic[];
}

export interface LoadedPlugin {
  manifest: PluginManifest;
  entries: PluginEntryAdapter[];
  fileTypes: string[];
  reporters: Record<string, (report: unknown) => string>;
}
