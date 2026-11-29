#!/usr/bin/env node
/** Shared engine protocol request for gate scripts. */
import { requestEngine } from "../../packages/testkit/src/engine/request.ts";

/**
 * Spawn one engine request and unwrap its result. Engine discovery and the
 * missing-engine skip (exit 4) stay in each gate, so gate semantics do not
 * change; only the spawn/parse/error logic is shared.
 */
export async function engineRequest(enginePath, command, payload, options = {}) {
  const response = await requestEngine(command, payload, {
    enginePath,
    id: options.id ?? "fixture",
    timeoutMs: options.timeoutMs,
    env: options.env,
    cwd: options.cwd,
  });
  if (!response.ok) {
    throw new Error(`${response.error.code}: ${response.error.message}`);
  }
  return response.result;
}
