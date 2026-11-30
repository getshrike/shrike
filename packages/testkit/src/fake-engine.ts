import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface FakeEngineResponse {
  result?: unknown;
  error?: { code: string; message: string; details?: unknown };
  /** Emit this raw text instead of an envelope. */
  raw?: string;
  delayMs?: number;
}

export interface FakeEngineOptions {
  /** Per-command canned responses. Unknown commands return an error. */
  responses?: Record<string, FakeEngineResponse>;
  /** Optional default result for every command. */
  defaultResult?: unknown;
  /** Exit code after handling one request. */
  exitCode?: number;
  /** Protocol version written into envelopes. Default "1.0". */
  protocolVersion?: string;
  /** Omit the result field from a successful envelope. */
  omitResult?: boolean;
}

/**
 * Write an executable fake engine for CLI tests.
 *
 * The fake speaks the same JSONL contract as the Rust engine; it does not
 * analyze anything. Tests should assert the host fails closed on malformed
 * responses, timeouts, and engine crashes.
 */
export function writeFakeEngine(
  directory: string,
  options: FakeEngineOptions = {},
): { path: string; cleanup: () => void } {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "shrike-engine");
  const payload = JSON.stringify({
    responses: options.responses ?? {},
    defaultResult: options.defaultResult,
    exitCode: options.exitCode ?? 0,
    protocolVersion: options.protocolVersion ?? "1.0",
    omitResult: options.omitResult ?? false,
  });
  const source = `#!/usr/bin/env node
const config = ${payload};
let buffer = "";
let handled = false;
let chain = Promise.resolve();
async function respond(line) {
  const request = JSON.parse(line);
  const canned = config.responses[request.command];
  const delay = canned && typeof canned.delayMs === "number" ? canned.delayMs : 0;
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  handled = true;
  if (canned && typeof canned.raw === "string") {
    if (canned.raw.length === 0) process.exit(config.exitCode);
    process.stdout.write(canned.raw);
    return;
  }
  if (canned && canned.error) {
    process.stdout.write(JSON.stringify({
      protocolVersion: config.protocolVersion,
      id: request.id,
      ok: false,
      error: canned.error,
    }) + "\\n");
    return;
  }
  if (!canned && config.defaultResult === undefined) {
    process.stdout.write(JSON.stringify({
      protocolVersion: config.protocolVersion,
      id: request.id,
      ok: false,
      error: { code: "unknown_command", message: "no fake response for " + request.command, details: [] },
    }) + "\\n");
    return;
  }
  const result = canned && "result" in canned ? canned.result : config.defaultResult;
  const envelope = {
    protocolVersion: config.protocolVersion,
    id: request.id,
    ok: true,
    ...(config.omitResult ? {} : { result }),
  };
  process.stdout.write(JSON.stringify(envelope) + "\\n");
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line.length > 0) chain = chain.then(() => respond(line));
  }
});
process.stdin.on("end", () => {
  chain.then(() => process.exit(handled ? config.exitCode : 1));
});
`;
  writeFileSync(path, source, "utf8");
  if (process.platform !== "win32") chmodSync(path, 0o755);
  return {
    path,
    cleanup: () => {
      if (existsSync(path)) rmSync(path, { force: true });
    },
  };
}
