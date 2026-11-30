import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";

import type { CleanupProjection } from "@shrike/protocol";

import type { ScanResult } from "./scan.ts";

interface EngineResponse {
  protocolVersion?: string;
  id?: string;
  ok?: boolean;
  result?: unknown;
  error?: { code?: string; message?: string; details?: unknown };
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One long-lived engine process attached to the LSP server.
 *
 * Diagnostics run on every debounced edit. Spawning the CLI and a new engine
 * for each edit pays process start, discovery, and a cold parse; this session
 * keeps the engine's summary cache, repository handle, and resolver warm, so a
 * refresh only parses files whose contents changed.
 */
export class EngineSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private stderr = "";
  private pending: Pending | null = null;
  private counter = 0;
  private closed = false;
  private readonly binary: string;
  private readonly timeoutMs: number;

  constructor(binary: string, timeoutMs = 120_000) {
    this.binary = binary;
    this.timeoutMs = timeoutMs;
  }

  request<T>(command: string, payload: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new Error("engine session closed"));
    if (this.pending !== null) {
      return Promise.reject(new Error("engine session is busy"));
    }
    const child = this.ensureChild();
    const id = `req_lsp_${++this.counter}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending === null) return;
        this.pending = null;
        this.child?.kill("SIGKILL");
        this.child = null;
        reject(new Error(`engine timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending = {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      };
      child.stdin.write(`${JSON.stringify({
        protocolVersion: "1.0",
        id,
        command,
        payload,
      })}\n`);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const pending = this.pending;
    this.pending = null;
    if (pending !== null) {
      clearTimeout(pending.timer);
      pending.reject(new Error("engine session closed"));
    }
    const child = this.child;
    this.child = null;
    this.buffer = "";
    child?.stdin.end();
    child?.kill("SIGTERM");
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child !== null) return this.child;
    const child = spawn(this.binary, ["serve"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-16_384);
    });
    child.on("error", (error) => this.fail(error));
    child.on("close", (code) => {
      this.fail(new Error(`engine exited ${code}${this.stderr.trim() ? `: ${this.stderr.trim()}` : ""}`));
    });
    child.stdin.on("error", (error) => this.fail(error));
    this.child = child;
    this.buffer = "";
    return child;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length === 0) continue;
      const pending = this.pending;
      if (pending === null) continue;
      this.pending = null;
      clearTimeout(pending.timer);
      let response: EngineResponse;
      try {
        response = JSON.parse(line) as EngineResponse;
      } catch {
        pending.reject(new Error("engine returned invalid JSON"));
        continue;
      }
      if (response.ok === true) {
        pending.resolve(response.result);
      } else {
        const detail = response.error?.message ?? "engine request failed";
        const code = response.error?.code;
        pending.reject(new Error(code ? `${code}: ${detail}` : detail));
      }
    }
  }

  private fail(error: Error): void {
    if (this.child === null) return;
    this.child = null;
    const pending = this.pending;
    this.pending = null;
    if (pending !== null) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

interface ScanPayloadResult {
  snapshot: {
    symbols?: Array<{ key?: unknown; span?: unknown }>;
  };
}

/**
 * Ask the warm engine for the current snapshot and its cleanup projection.
 * This is the same engine pair the CLI uses (`scan` then `cleanup`); the
 * server still never computes or applies a candidate itself.
 */
export async function runEngineScan(
  session: EngineSession,
  root: string,
): Promise<ScanResult> {
  const scanned = await session.request<ScanPayloadResult>("scan", {
    root,
    cacheDir: engineCacheDir(root),
  });
  const snapshot = scanned.snapshot;
  if (!snapshot || !Array.isArray(snapshot.symbols)) {
    throw new Error("scan returned no snapshot symbols");
  }
  const symbols = snapshot.symbols.filter(
    (symbol): symbol is { key: string; span?: { line: number; endLine?: number } } =>
      typeof symbol === "object" && symbol !== null && typeof symbol.key === "string",
  );
  const cleanup = await session.request<CleanupProjection>("cleanup", {
    snapshot: scanned.snapshot,
    options: { confidenceThreshold: "strong", guardAndGo: true },
  });
  if (!cleanup || !Array.isArray(cleanup.candidates)) {
    throw new Error("cleanup returned no candidates");
  }
  return {
    snapshot: { symbols },
    cleanup: { candidates: cleanup.candidates },
  };
}

/** Default cache location for an engine scan rooted at `root`. */
export function engineCacheDir(root: string): string {
  return join(root, ".shrike", "cache");
}
