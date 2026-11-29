/** Supported agent hook installers. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  canonicalize, isRecord, stableStringify as stable,
} from "@shrike/receipts";
export { isRecord };

export type HookTarget = "claude" | "cursor" | "opencode";

export interface InstallResult {
  /** Primary configuration path that was changed. */
  path: string;
  changed: boolean;
  /** Every file touched or considered. */
  files: string[];
}

export class HookConfigError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${message}: ${path}`);
    this.name = "HookConfigError";
    this.path = path;
  }
}

export const HOOK_COMMAND = "npx getshrike hook run --quiet";
export const OPENCODE_PLUGIN_MARKER = "// shrike-hook v1";

export function readJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new HookConfigError(path, "refusing to overwrite invalid JSON");
  }
  if (!isRecord(parsed)) {
    throw new HookConfigError(path, "refusing to overwrite a non-object config");
  }
  return parsed;
}

export function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content, "utf8");
  renameSync(temporary, path);
}

export function writeJsonIfChanged(
  path: string,
  value: Record<string, unknown>,
  before: Record<string, unknown> | null,
): boolean {
  if (before !== null && stable(before) === stable(value)) return false;
  writeFileAtomic(path, `${stable(value, 2)}\n`);
  return true;
}

export function isShrikeCommand(value: unknown): boolean {
  return typeof value === "string" && value.includes("shrike hook run");
}

export function isShrikeHookEntry(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (isShrikeCommand(value.command)) return true;
  if (Array.isArray(value.hooks)) {
    return value.hooks.some((hook) => isRecord(hook) && isShrikeCommand(hook.command));
  }
  return false;
}
