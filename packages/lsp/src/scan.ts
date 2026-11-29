import { spawn } from "node:child_process";

import type { CleanupCandidate as ProtocolCleanupCandidate } from "@shrike/protocol";

export interface ScanSymbol {
  key: string;
  span?: { line: number; endLine?: number };
}

export type CleanupCandidate = Pick<
  ProtocolCleanupCandidate,
  "id" | "kind" | "subject" | "confidence" | "action" | "evidence" | "gaps" | "impact"
>;

export interface ScanResult {
  snapshot: { symbols: ScanSymbol[] };
  cleanup: { candidates: CleanupCandidate[] };
}

export interface ScanOptions {
  root: string;
  cli?: string;
  timeoutMs?: number;
}

function commandFor(cli: string): { command: string; args: string[] } {
  const scanArgs = ["scan", "--cleanup", "--json"];
  if (/\.(?:[cm]?js|ts)$/.test(cli)) {
    return { command: process.execPath, args: [cli, ...scanArgs] };
  }
  return { command: cli, args: scanArgs };
}

function isScanResult(value: unknown): value is ScanResult {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const snapshot = record.snapshot as { symbols?: unknown } | undefined;
  const cleanup = record.cleanup as { candidates?: unknown } | undefined;
  return Array.isArray(snapshot?.symbols) && Array.isArray(cleanup?.candidates) &&
    (cleanup.candidates as unknown[]).every((candidate) => {
      if (typeof candidate !== "object" || candidate === null) return false;
      const item = candidate as Record<string, unknown>;
      return typeof item.id === "string" && typeof item.kind === "string" &&
        typeof item.subject === "string" && typeof item.action === "string";
    });
}

/** Run `shrike scan --cleanup --json` and parse the result. */
export function runScan(options: ScanOptions): Promise<ScanResult> {
  const cli = options.cli ?? process.env.SHRIKE_CLI ?? "shrike";
  const { command, args } = commandFor(cli);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.root,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new Error(`scan timed out after ${options.timeoutMs ?? 120_000}ms`));
    }, options.timeoutMs ?? 120_000);
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code !== 0 && code !== 1) {
        reject(new Error(`scan exited ${code}: ${Buffer.concat(stderr).toString("utf8").trim()}`));
        return;
      }
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(stdout).toString("utf8"));
        if (!isScanResult(parsed)) throw new Error("missing snapshot.symbols or cleanup.candidates");
        resolve(parsed);
      } catch (error) {
        reject(new Error(`scan returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`));
      }
    });
  });
}
