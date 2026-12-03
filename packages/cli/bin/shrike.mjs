#!/usr/bin/env node
/**
 * npm launcher.
 *
 * Enables Node's on-disk compile cache, then runs the bundled CLI in this
 * process. Running in-process keeps the published command to one Node start
 * instead of spawning a second copy of the runtime. The cache is optional: a
 * missing or read-only cache directory must never block a command.
 */
import * as nodeModule from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

function cacheDirectory() {
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Caches", "getshrike", "compile-cache");
  }
  if (process.platform === "win32") {
    return join(
      process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
      "getshrike",
      "compile-cache",
    );
  }
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "getshrike", "compile-cache");
}

// `enableCompileCache` arrived in Node 22.1. Older Node 22 releases still run
// the CLI; they just compile the bundle on every start.
if (typeof nodeModule.enableCompileCache === "function") {
  try {
    nodeModule.enableCompileCache(process.env.NODE_COMPILE_CACHE || cacheDirectory());
  } catch {
    // The CLI still runs when the cache cannot be created or written.
  }
}

await import("../dist/main.js");
